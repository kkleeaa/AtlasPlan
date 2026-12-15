import { renderDashboard } from "./dashboard.js?v=7";
import { parseIEP, normalizeParsedStudent, sanitizePlanText, Student, placeholderEncryptedStorage } from "./parser.js?v=3";
import { educationalTools, recommendTools } from "./toolMatcher.js";
import { generateAAC, materialToMarkdown } from "./aacGenerator.js";
import { teacherCoach, streamTeacherCoach, renderMarkdown } from "./chatbot.js?v=gemini6";
import { createProgressEntry, summarizeProgress, generateParentReport } from "./evaluation.js";
import "./vendor/jspdf.umd.min.js";

document.documentElement.dataset.pdfExporter = typeof window.jspdf?.jsPDF === "function" ? "ready" : "missing";

function atlasApi(path) {
  return window.AtlasReliability?.apiUrl?.(path) ?? path;
}

async function atlasFetch(url, options = {}) {
  if (window.AtlasReliability?.fetchWithRetry) {
    return window.AtlasReliability.fetchWithRetry(url, options, { attempts: 3, timeoutMs: 10000 });
  }
  return fetch(url, options);
}

function setBooleanAttribute(node, attributeName, enabled) {
  if (!node) return;
  if (enabled) node.setAttribute(attributeName, "");
  else node.removeAttribute(attributeName);
}

function focusElementSafely(node) {
  if (!node || typeof node.focus !== "function") return;
  try {
    node.focus({ preventScroll: true });
  } catch {
    node.focus();
  }
}

function createLocalId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `atlas-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function safeLocalJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch (error) {
    console.warn(`Të dhënat lokale “${key}” nuk mund të lexoheshin; po përdoret vlera rezervë.`, error);
    return fallback;
  }
}

function safeLocalSet(key, value) {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch (error) {
    console.warn(`Të dhënat lokale “${key}” nuk mund të ruheshin.`, error);
    return false;
  }
}

function normalizeReportsByStudentMap(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  return Object.fromEntries(Object.entries(input).map(([studentId, value]) => {
    if (Array.isArray(value)) {
      const latest = value[value.length - 1];
      return [studentId, latest && typeof latest === "object" && !Array.isArray(latest) ? latest : {}];
    }
    return [studentId, value && typeof value === "object" && !Array.isArray(value) ? value : {}];
  }));
}

let persistentStateCache = null;

async function loadPersistentState() {
  if (persistentStateCache) return persistentStateCache;
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 1500);
  try {
    const response = await fetch(atlasApi("/api/app-state"), { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    persistentStateCache = payload?.state && typeof payload.state === "object" ? payload.state : {};
  } catch (error) {
    console.warn("Ruajtja në server nuk është e disponueshme; po përdoret kopja lokale.", error);
    persistentStateCache = {};
  } finally {
    window.clearTimeout(timeout);
  }
  return persistentStateCache;
}

async function persistServerState(patch) {
  persistentStateCache = { ...(persistentStateCache || {}), ...patch };
  try {
    const response = await atlasFetch(atlasApi("/api/app-state"), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      keepalive: true,
      body: JSON.stringify({ state: patch })
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  } catch (error) {
    console.warn("Ndryshimi u ruajt lokalisht, por sinkronizimi me serverin dështoi.", error);
  }
}

async function persistServerStateOrThrow(patch) {
  persistentStateCache = { ...(persistentStateCache || {}), ...patch };
  const response = await atlasFetch(atlasApi("/api/app-state"), {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    keepalive: true,
    body: JSON.stringify({ state: patch })
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw new Error(payload?.error || `HTTP ${response.status}`);
  }
}

const storedTeachingMaterials = safeLocalJson("atlas-teaching-materials", []);

const teacherRoutes = [
  ["dashboard", "PN", "Paneli"],
  ["students", "NX", "Profilet e nxënësve"],
  ["upload", "PI", "Ngarko PIA"],
  ["tools", "BM", "Biblioteka e Materialeve"],
  ["schedules", "OR", "Orari"],
  ["boards", "GM", "Gjenero materiale"],
  ["progress", "PR", "Ndjekja e progresit"],
  ["reports", "RP", "Raporte për prindër"],
  ["coach", "AI", "Atlas - trajneri AI"],
  ["settings", "CI", "Cilësimet"]
];
const parentRoutes = [
  ["progress", "PR", "Progresi i fëmijës"],
  ["reports", "RP", "Raportet"],
  ["schedules", "OR", "Orari"],
  ["boards", "GM", "Gjenero materiale"],
  ["settings", "CI", "Cilësimet"]
];
const adminRoutes = [["admin", "AD", "Paneli i administratorit"], ["settings", "CI", "Cilësimet"]];
let routes = teacherRoutes;

const state = {
  route: "dashboard",
  students: [],
  currentStudent: null,
  studentProfileOpen: false,
  reportPreviewOpen: false,
  activity: [],
  recommendations: [],
  progressEntries: [],
  progressByStudent: {},
  progressHistoryStudentId: "all",
  reportsByStudent: {},
  planAnalysesByStudent: {},
  progressSummary: summarizeProgress([]),
  chatMessages: [],
  completedGoals: new Set(),
  lastMaterial: null,
  selectedMood: "I/e qetë",
  scheduleDay: (new Date().getDay() + 6) % 7,
  scheduleWeekOffset: 0,
  selectedScheduleDate: new Date().toISOString().slice(0, 10),
  scheduleByStudent: {},
  calendarYear: new Date().getFullYear(),
  calendarEvents: [],
  teachingMaterials: Array.isArray(storedTeachingMaterials) ? storedTeachingMaterials : [],
  uploadedPlanText: "",
  uploadedPlanFileName: "",
  pendingPlanAnalysis: null,
  theme: "light"
};

const defaultRoleData = {
  teachers: [],
  parents: [],
  admins: [{ id: "admin-demo", name: "Administratori", username: "admin", email: "admin@atlas.al" }]
};
function normalizeAccount(account, fallbackRoleKey, fallbackIndex = 0) {
  if (!account || typeof account !== "object") return null;
  const defaultAccount = defaultRoleData[fallbackRoleKey]?.[fallbackIndex];
  const safeName = String(account.name || defaultAccount?.name || "Përdorues").trim();
  const safeEmail = String(account.email || defaultAccount?.email || "").trim();
  const derivedUsername = String(
    account.username
      || safeEmail.split("@")[0]
      || defaultAccount?.username
      || `${fallbackRoleKey.slice(0, -1)}${fallbackIndex + 1}`
  ).trim().toLowerCase();
  return {
    ...account,
    name: safeName,
    email: safeEmail,
    username: derivedUsername
  };
}

function loadRoleData() {
  return Object.fromEntries(Object.entries(defaultRoleData).map(([key, demoAccountsForRole]) => {
    const normalizedDefaults = demoAccountsForRole.map((account, index) => normalizeAccount(account, key, index));
    return [key, normalizedDefaults];
  }));
}
const roleData = loadRoleData();
try { localStorage.removeItem("atlas-role-data"); } catch { /* Injoro dështimet lokale të pastrimit. */ }

function replaceRoleData(nextRoleData = {}) {
  Object.keys(defaultRoleData).forEach((key) => {
    const normalized = (Array.isArray(nextRoleData[key]) ? nextRoleData[key] : defaultRoleData[key])
      .map((account, index) => normalizeAccount(account, key, index))
      .filter(Boolean);
    roleData[key] = normalized;
  });
}

let accountToken = null;

function accountHeaders(token = accountToken) {
  return { "Content-Type": "application/json", Authorization: `Bearer ${token || ""}` };
}

async function loginWithServer(role, username, password) {
  const response = await fetch(atlasApi("/api/login"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role, username, password })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload?.error || `HTTP ${response.status}`);
  accountToken = payload.token;
  replaceRoleData(payload.roleData || {});
  return normalizeAccount(payload.user, `${role}s`, 0);
}

async function createAccountOnServer(payload) {
  const response = await fetch(atlasApi("/api/accounts"), {
    method: "POST",
    headers: accountHeaders(),
    body: JSON.stringify(payload)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error || `HTTP ${response.status}`);
  replaceRoleData(data.roleData || {});
  return data.welcomeEmailSent;
}

async function saveAccountSettings(form) {
  const fields = new FormData(form);
  const payload = { currentPassword: fields.get("currentPassword") };
  if (form.id === "accountPasswordForm") {
    payload.newPassword = fields.get("newPassword");
    if (payload.newPassword !== fields.get("confirmPassword")) {
      toast("Fjalëkalimet e reja nuk përputhen.");
      return;
    }
  } else {
    if (fields.get("username").trim() !== activeUser.username) payload.username = fields.get("username");
    if (fields.get("email").trim() !== activeUser.email) payload.email = fields.get("email");
    if (payload.username === undefined && payload.email === undefined) {
      toast("Nuk ka ndryshime për të ruajtur.");
      return;
    }
  }
  const token = accountToken;
  const submit = form.querySelector('button[type="submit"]');
  submit.disabled = true;
  try {
    const response = await fetch(atlasApi("/api/profile"), {
      method: "PATCH",
      headers: accountHeaders(token),
      body: JSON.stringify(payload)
    });
    const data = await response.json().catch(() => ({}));
    if (token !== accountToken) return;
    if (response.status === 401) logout();
    if (!response.ok) throw new Error(data?.error || `HTTP ${response.status}`);
    activeUser = normalizeAccount(data.user, `${activeRole}s`);
    const accounts = roleData[`${activeRole}s`];
    const index = accounts.findIndex(({ id }) => id === activeUser.id);
    if (index >= 0) accounts[index] = activeUser;
    if (state.route === "settings") navigate("settings");
    toast("Ndryshimet u ruajtën.");
  } catch (error) {
    toast(error.message || "Ndryshimet nuk mund të ruheshin.");
  } finally {
    submit.disabled = false;
  }
}

async function deleteChildRelatedDataOnServer(studentId) {
  const response = await atlasFetch(atlasApi(`/api/children/${encodeURIComponent(studentId)}/related-data`), {
    method: "DELETE"
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 404) throw new Error("Backend-i duhet të rifillohet për fshirjen e të dhënave të fëmijës.");
  if (!response.ok) throw new Error(data?.error || `HTTP ${response.status}`);
  return data;
}

async function deleteAccountOnServer(accountType, accountId) {
  const response = await atlasFetch(atlasApi(`/api/accounts/${encodeURIComponent(accountType)}/${encodeURIComponent(accountId)}`), {
    method: "DELETE",
    headers: accountHeaders()
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 404) throw new Error("Backend-i duhet të rifillohet për menaxhimin e llogarive.");
  if (!response.ok) throw new Error(data?.error || `HTTP ${response.status}`);
  replaceRoleData(data?.roleData || {});
}
let activeRole = null;
let activeUser = null;
let appInitialized = false;
let loginInProgress = false;
const atlasChatSessionId = localStorage.getItem("atlas-chat-session") || createLocalId();
safeLocalSet("atlas-chat-session", atlasChatSessionId);

const scheduleDays = ["E hënë", "E martë", "E mërkurë", "E enjte", "E premte", "E shtunë", "E diel"];

function createInitialSchedule() {
  const activities = [
    ["Mirëseardhja", "Lexim", "Matematikë", "Pushim", "Art dhe krijimtari"],
    ["Rrethi i mëngjesit", "Gjuhë shqipe", "Shkencë", "Pushim", "Lojë e udhëhequr"],
    ["Mirëseardhja", "Matematikë", "Lexim", "Pushim", "Muzikë"],
    ["Rrethi i mëngjesit", "Shkencë", "Gjuhë shqipe", "Pushim", "Punë në grup"],
    ["Planifikimi i ditës", "Lexim", "Matematikë", "Pushim", "Reflektim javor"]
  ];
  const times = [["08:00", "08:45"], ["08:45", "09:30"], ["09:45", "10:30"], ["10:30", "11:00"], ["11:00", "11:45"]];
  return activities.map((day, dayIndex) => day.map((activity, slotIndex) => ({
    id: `${dayIndex}-${slotIndex}`,
    start: times[slotIndex][0],
    end: times[slotIndex][1],
    activity,
    goal: "",
    completed: false
  })));
}

function buildContextualActivityFeed() {
  const students = visibleStudents();
  const current = students.find((student) => student.id === state.currentStudent?.id) || students[0] || null;
  if (!current) {
    return [
      { title: "Nuk ka profile të caktuara", detail: "Administratori duhet të lidhë të paktën një fëmijë me këtë llogari." },
      { title: "Gati për fillim", detail: "Sapo të caktohet një profil, këtu do të shfaqen përditësimet reale të punës." }
    ];
  }
  const progressCount = Array.isArray(state.progressByStudent?.[current.id]) ? state.progressByStudent[current.id].length : 0;
  const reportValue = state.reportsByStudent?.[current.id];
  const hasReport = Array.isArray(reportValue) ? reportValue.length > 0 : Boolean(reportValue && Object.keys(reportValue).length);
  return [
    { title: "Profili aktiv u ngarkua", detail: `Po punoni me profilin e ${current.name}.` },
    progressCount
      ? { title: "Ndjekja e progresit është aktive", detail: `Janë regjistruar ${progressCount} vëzhgime për ${current.name}.` }
      : { title: "Ndjekja e progresit është gati", detail: `Ende nuk ka vëzhgime të regjistruara për ${current.name}.` },
    hasReport
      ? { title: "Raporti i prindit është ruajtur", detail: `Ekziston të paktën një raport i lidhur me ${current.name}.` }
      : { title: "Raporti i prindit nuk është krijuar ende", detail: `Kur të ruani raportin e parë për ${current.name}, ai do të shfaqet këtu.` }
  ];
}

function syncContextualActivityFeed(force = false) {
  const genericTitles = new Set([
    "Profili shembull u ngarkua",
    "Ndjekja e progresit është aktive",
    "Profili aktiv u ngarkua",
    "Ndjekja e progresit është gati",
    "Raporti i prindit është ruajtur",
    "Raporti i prindit nuk është krijuar ende",
    "Nuk ka profile të caktuara",
    "Gati për fillim"
  ]);
  if (force || !Array.isArray(state.activity) || !state.activity.length || state.activity.every((item) => genericTitles.has(String(item?.title || "")))) {
    state.activity = buildContextualActivityFeed();
  }
}

const root = document.getElementById("viewRoot");
const navList = document.getElementById("navList");
const pageTitle = document.getElementById("pageTitle");
const sidebar = document.getElementById("sidebar");
const searchInput = document.getElementById("globalSearch");
const searchResults = document.getElementById("searchResults");
const modalBackdrop = document.getElementById("modalBackdrop");
const modalTitle = document.getElementById("modalTitle");
const modalEyebrow = document.getElementById("modalEyebrow");
const modalBody = document.getElementById("modalBody");
const toastRegion = document.getElementById("toastRegion");
const roleGate = document.getElementById("roleGate");
const roleWelcome = document.getElementById("roleWelcome");
const roleLoginForm = document.getElementById("roleLoginForm");
const loginError = document.getElementById("loginError");
document.getElementById("logoutButton").addEventListener("click", logout);
window.addEventListener("atlas-login", handleRoleLogin);
if (window.AtlasPendingLogin) {
  const pendingLogin = window.AtlasPendingLogin;
  window.AtlasPendingLogin = null;
  queueMicrotask(() => handleRoleLogin({ detail: pendingLogin }));
}

function showRoleLogin(role) {
  document.getElementById("selectedRole").value = role;
  document.getElementById("roleLoginTitle").textContent = `Hyr si ${{ admin: "Admin", teacher: "Mësues", parent: "Prind" }[role]}`;
  roleWelcome.classList.add("hidden");
  roleLoginForm.classList.remove("hidden");
  loginError.classList.add("hidden");
  focusElementSafely(roleLoginForm.elements.username);
}

function showRoleChoices() {
  roleLoginForm.reset();
  roleLoginForm.classList.add("hidden");
  roleWelcome.classList.remove("hidden");
}

function getDefaultRouteForRole(role, hasVisibleStudents) {
  if (role === "admin") return "admin";
  if (role === "parent") return hasVisibleStudents ? "progress" : "boards";
  return hasVisibleStudents ? "dashboard" : "students";
}

async function handleRoleLogin(event) {
  if (loginInProgress) return;
  loginInProgress = true;
  try {
    window.AtlasPendingLogin = null;
    const formData = event.detail || Object.fromEntries(new FormData(roleLoginForm).entries());
    const role = String(formData.role || "");
    let user;
    try {
      user = await loginWithServer(role, String(formData.username || ""), String(formData.password || ""));
    } catch (error) {
      loginError.textContent = error?.message || "Username ose fjalëkalimi nuk është i saktë për këtë rol.";
      loginError.classList.remove("hidden");
      return;
    }
    activeRole = role;
    activeUser = user;
    safeLocalSet("atlas-active-session", JSON.stringify({ role, userId: user.id }));
    routes = role === "teacher" ? teacherRoutes : role === "parent" ? parentRoutes : adminRoutes;
    roleGate.classList.add("hidden");
    document.querySelector(".app-shell").removeAttribute("inert");
    setBooleanAttribute(document.querySelector(".atlas-guide-widget"), "inert", role !== "teacher");
    document.querySelector(".atlas-guide-widget")?.classList.toggle("hidden", role !== "teacher");
    document.getElementById("roleLabel").textContent = `${{ admin: "Administrator", teacher: "Mësues", parent: "Prind" }[role]} · ${user.name}`;
    try {
      if (!appInitialized) await init();
      else {
        const firstVisibleStudent = visibleStudents()[0] || null;
        if (firstVisibleStudent) activateStudent(firstVisibleStudent);
        else state.currentStudent = null;
        syncContextualActivityFeed(true);
        renderNavigation();
        navigate(getDefaultRouteForRole(role, Boolean(firstVisibleStudent)));
        void loadCalendarEvents();
      }
    } catch (error) {
      console.error("AtlasPlan initialization failed.", error);
      try {
        if (!state.students.length) state.students = [];
        state.currentStudent = visibleStudents()[0] || state.students[0] || null;
        if (state.currentStudent) {
          state.progressByStudent[state.currentStudent.id] ||= [];
          state.progressEntries = state.progressByStudent[state.currentStudent.id];
        } else {
          state.progressEntries = [];
        }
        appInitialized = true;
        renderNavigation();
        navigate(getDefaultRouteForRole(activeRole, Boolean(state.currentStudent)));
        toast("Aplikacioni u hap në mënyrën rezervë; disa të dhëna do të sinkronizohen më vonë.");
      } catch (recoveryError) {
        console.error("AtlasPlan recovery failed.", recoveryError);
        roleGate.classList.remove("hidden");
        document.querySelector(".app-shell").setAttribute("inert", "");
        loginError.textContent = `Aplikacioni nuk mundi të hapej. ${recoveryError?.message || error?.message || "Rifreskoni faqen."}`;
        loginError.classList.remove("hidden");
      }
    }
  } finally {
    loginInProgress = false;
  }
}

function logout() {
  if (accountToken) {
    void fetch(atlasApi("/api/logout"), {
      method: "POST", headers: accountHeaders()
    }).catch(() => {});
  }
  accountToken = null;
  localStorage.removeItem("atlas-active-session");
  activeRole = null;
  activeUser = null;
  syncAtlasWidgetVisibility();
  document.querySelector(".app-shell").setAttribute("inert", "");
  roleGate.classList.remove("hidden");
  window.AtlasAuth?.showRoles();
}

async function init() {
  const persistent = await loadPersistentState();
  const savedStudents = Array.isArray(persistent.students) ? persistent.students : safeLocalJson("atlas-students", null);
  const validSavedStudents = Array.isArray(savedStudents)
    ? savedStudents.filter((student) => student && typeof student === "object" && !Array.isArray(student))
    : [];
  state.students = validSavedStudents.length
    ? validSavedStudents.map((student) => new Student(migrateStudentName(student)))
    : [];
  state.students.forEach((student) => {
    student.teacherId ||= "";
    student.parentId ||= "";
  });
  safeLocalSet("atlas-students", JSON.stringify(state.students));
  state.currentStudent = visibleStudents()[0] || state.students[0] || null;
  const savedSchedules = persistent.scheduleByStudent || safeLocalJson("atlas-schedules", null);
  state.scheduleByStudent = savedSchedules && typeof savedSchedules === "object" && !Array.isArray(savedSchedules) ? savedSchedules : {};
  state.students.forEach((student) => getStudentSchedule(student.id));
  safeLocalSet("atlas-schedules", JSON.stringify(state.scheduleByStudent));
  seedProgress();
  const savedProgress = persistent.progressByStudent || safeLocalJson("atlas-progress", null);
  state.progressByStudent = savedProgress && typeof savedProgress === "object" && !Array.isArray(savedProgress)
    ? savedProgress
    : Object.fromEntries(state.students.map((student, index) => [student.id, index === 0 ? state.progressEntries : []]));
  state.students.forEach((student) => { state.progressByStudent[student.id] ||= []; });
  state.progressEntries = state.currentStudent ? (state.progressByStudent[state.currentStudent.id] || []) : [];
  persistProgress();
  const savedReports = persistent.reportsByStudent || safeLocalJson("atlas-reports", readStoredObject("atlas-parent-reports"));
  state.reportsByStudent = savedReports && typeof savedReports === "object" && !Array.isArray(savedReports)
    ? normalizeReportsByStudentMap(savedReports)
    : Object.fromEntries(state.students.map((student) => [student.id, {}]));
  state.planAnalysesByStudent = {};
  try { localStorage.removeItem("atlas-plan-analyses"); } catch { /* Injoro dështimet lokale të pastrimit. */ }
  const storedTeachingMaterials = safeLocalJson("atlas-teaching-materials", state.teachingMaterials);
  const serverTeachingMaterials = Array.isArray(persistent.teachingMaterials) ? persistent.teachingMaterials : null;
  state.teachingMaterials = Array.isArray(storedTeachingMaterials) && storedTeachingMaterials.length
    ? storedTeachingMaterials
    : Array.isArray(serverTeachingMaterials)
      ? serverTeachingMaterials
      : state.teachingMaterials;
  refreshDerivedState();
  syncContextualActivityFeed(true);
  state.chatMessages = [
    {
      role: "ai",
      text: "Përshëndetje! Unë jam Atlas, si mund të ndihmoj?",
      time: new Date()
    }
  ];
  bindGlobalEvents();
  appInitialized = true;
  renderNavigation();
  navigate(getDefaultRouteForRole(activeRole, Boolean(visibleStudents()[0])));
  void loadCalendarEvents();
}

async function loadSampleStudent() {
  try {
    const response = await atlasFetch("data/sampleIEP.json");
    if (!response.ok) throw new Error("Sample unavailable");
    return await response.json();
  } catch {
    return {
      studentName: "Maya Johnson",
      age: 8,
      diagnosis: "Çrregullim i spektrit të autizmit me nevoja për përpunim shqisor",
      communicationAbilities: "Përdor fraza të shkurtra, zgjedhje me figura dhe përgjigje po/jo.",
      fineMotorGoals: ["Të shkruajë emrin me formim më të qëndrueshëm të shkronjave"],
      grossMotorGoals: ["Të ndjekë një rutinë lëvizjeje me tre hapa"],
      speechGoals: ["Të përdorë një kërkesë me pesë fjalë me mbështetje vizuale"],
      sensoryNeeds: ["Ulja e zhurmës", "Pushime për lëvizje", "Qasje në kënd qetësie"],
      behaviorTriggers: ["Kalime me zhurmë", "Ndryshime të papritura të orarit"],
      preferredReinforcers: ["Zgjedhje ngjitësesh", "Kohë për vizatim"],
      immediateObjectives: ["Të kërkojë pushim me kartë me figurë"],
      longTermObjectives: ["Të përdorë orarin vizual gjatë ditës shkollore"],
      strengths: ["Kujtesë e fortë vizuale", "I/e pëlqen të ndihmojë shokët"],
      challenges: ["Vështirësi në ambiente me zhurmë"]
    };
  }
}

function seedProgress() {
  state.progressEntries = [
    createProgressEntry({ date: "2026-07-08", goal: "Përdor orarin vizual", result: "Kontrolloi orarin pas një kujtese të shkurtër." }),
    createProgressEntry({ date: "2026-07-09", goal: "Kërkon pushim", result: "Përdori kartën e pushimit në mënyrë të pavarur." }),
    createProgressEntry({ date: "2026-07-10", goal: "Sekuenca e larjes së duarve", result: "Përfundoi hapat e sapunit dhe shpëlarjes pa ndihmë." })
  ];
}

function refreshDerivedState() {
  state.progressSummary = summarizeProgress(state.progressEntries);
  state.recommendations = state.currentStudent ? recommendTools(state.currentStudent) : [];
}

function renderNavigation() {
  navList.innerHTML = routes
    .map(([id, icon, label]) => `<button class="nav-button" data-route="${id}" aria-current="${id === state.route ? "page" : "false"}"><span aria-hidden="true">${icon}</span><span>${label}</span></button>`)
    .join("");
}

function bindGlobalEvents() {
  document.addEventListener("click", handleClick);
  document.addEventListener("submit", handleSubmit);
  document.addEventListener("input", handleInput);
  document.addEventListener("change", handleChange);
  document.addEventListener("dragstart", handleScheduleDragStart);
  document.addEventListener("dragover", handleScheduleDragOver);
  document.addEventListener("dragleave", handleScheduleDragLeave);
  document.addEventListener("drop", handleScheduleDrop);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && event.target.matches("[data-dashboard-goal]")) {
      event.preventDefault();
      event.target.blur();
    }
    if (event.key === "Escape") closeModal();
  });
  searchInput.addEventListener("input", handleSearch);
  window.addEventListener("storage", handleLiveDataUpdate);
  window.setInterval(refreshParentLiveData, 15000);
}

function readStoredObject(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function persistReports() {
  localStorage.setItem("atlas-parent-reports", JSON.stringify(state.reportsByStudent));
  void persistServerState({ reportsByStudent: state.reportsByStudent });
}

function persistPlanAnalyses() {
  return;
}

function handleLiveDataUpdate(event) {
  if (event.key === "atlas-progress" && event.newValue) {
    try {
      state.progressByStudent = JSON.parse(event.newValue) || {};
      state.progressEntries = getStudentProgress(state.currentStudent?.id);
      refreshDerivedState();
      if (state.route === "progress" || state.route === "reports") navigate(state.route, { keepReportPreview: state.reportPreviewOpen });
    } catch { /* Injoro të dhënat jo të plota gjatë sinkronizimit. */ }
  }
  if (event.key === "atlas-schedules" && event.newValue) {
    try {
      state.scheduleByStudent = JSON.parse(event.newValue) || {};
      if (state.route === "schedules") navigate("schedules");
    } catch { /* Injoro të dhënat jo të plota gjatë sinkronizimit. */ }
  }
  const teacherId = calendarTeacherId();
  if (teacherId && event.key === `atlas-calendar-${teacherId}` && event.newValue) {
    try {
      state.calendarEvents = filterCalendarEventsForRole(JSON.parse(event.newValue) || []);
      if (state.route === "schedules" || state.route === "dashboard") navigate(state.route);
    } catch { /* Injoro të dhënat jo të plota gjatë sinkronizimit. */ }
  }
}

async function refreshParentLiveData() {
  if (activeRole !== "parent") return;
  const previous = JSON.stringify(state.calendarEvents);
  await loadCalendarEvents();
  if (previous !== JSON.stringify(state.calendarEvents) && (state.route === "schedules" || state.route === "dashboard")) navigate(state.route);
}

function handleClick(event) {
  void handleClickAsync(event);
}

async function handleClickAsync(event) {
  const routeButton = event.target.closest("[data-route]");
  if (routeButton) {
    navigate(routeButton.dataset.route);
    return;
  }

  const actionButton = event.target.closest("[data-action]");
  if (!actionButton) return;
  const { action, toolId, goalIndex, studentId, dayIndex, slotId } = actionButton.dataset;

  const actions = {
    "toggle-sidebar": () => sidebar.classList.toggle("open"),
    "toggle-theme": toggleTheme,
    "toggle-dashboard-goal": () => toggleDashboardGoal(Number(goalIndex)),
    "open-student-profile": () => showStudentProfile(studentId),
    "select-progress-student": () => {
      const student = visibleStudents().find((item) => item.id === studentId);
      if (student) { activateStudent(student); navigate("progress"); }
    },
    "back-student-list": showStudentList,
    "open-add-student": () => activeRole === "admin" ? openAddStudentModal() : toast("Vetëm administratori mund të shtojë fëmijë."),
    "edit-admin-student": () => activeRole === "admin" ? openEditStudentModal(studentId) : toast("Vetëm administratori mund të ndryshojë profilet."),
    "remove-teaching-material": () => removeTeachingMaterial(actionButton.dataset.materialId),
    "open-report-preview": () => openReportPreview(studentId),
    "back-report-list": showReportList,
    "schedule-day": () => selectScheduleDay(Number(dayIndex)),
    "schedule-student": () => selectScheduleStudent(studentId),
    "schedule-next-week": nextScheduleWeek,
    "schedule-previous-week": previousScheduleWeek,
    "manage-selected-date": () => openCalendarDate(state.selectedScheduleDate),
    "toggle-slot-complete": () => toggleScheduleSlot(slotId),
    "edit-schedule-slot": () => openScheduleSlotEditor(slotId),
    "open-full-calendar": openCalendarModal,
    "calendar-previous-year": () => changeCalendarYear(-1),
    "calendar-next-year": () => changeCalendarYear(1),
    "calendar-today": () => { state.calendarYear = new Date().getFullYear(); openCalendarModal(); },
    "open-calendar-date": () => openCalendarDate(actionButton.dataset.date),
    "view-schedule-date": () => selectScheduleDate(actionButton.dataset.date),
    "edit-calendar-event": () => openCalendarDate(actionButton.dataset.date, actionButton.dataset.eventId),
    "delete-calendar-event": () => deleteCalendarEvent(actionButton.dataset.eventId),
    "save-calendar-event": () => {
      const form = document.getElementById("calendarEventForm");
      if (form?.reportValidity()) saveCalendarEvent(new FormData(form));
    },
    "close-modal": closeModal,
    "parse-plan": generatePlan,
    "confirm-plan-save": openPlanStudentPicker,
    "show-plan-save-options": openPlanSaveConfirmation,
    "skip-plan-save": skipPlanSave,
    "assign-plan-student": () => assignPlanToStudent(studentId),
    "tool-details": () => showToolDetails(toolId),
    "generate-aac": generateAACFromInput,
    "copy-material": copyMaterial,
    "print-view": () => window.print(),
    "print-parent-report": printParentReport,
    "download-report-pdf": printReportAsPdf,
    "edit-parent-report": () => setReportEditMode(true),
    "cancel-report-edit": () => setReportEditMode(false),
    "download-placeholder": () => toast("Eksporti PDF është gati si funksion provë për integrim të ardhshëm."),
    "edit-material": enableMaterialEditing,
    "regenerate-material": generateAACFromInput,
    "send-chat": () => sendCoachMessage(document.getElementById("chatInput")?.value || ""),
    "mood": () => selectMood(actionButton),
    "generate-report": renderParentReport,
    "backup-placeholder": () => toast(placeholderEncryptedStorage().message),
    "clear-memory": clearMemory
  };

  if (action === "delete-account") {
    try {
      await deleteAccountOnServer(actionButton.dataset.accountType, actionButton.dataset.accountId);
      state.students.forEach((student) => {
        if (student.teacherId === actionButton.dataset.accountId) student.teacherId = "";
        if (student.parentId === actionButton.dataset.accountId) student.parentId = "";
      });
      saveStudents();
      navigate("admin");
      toast("Llogaria u fshi.");
    } catch (error) {
      console.error("Account deletion failed.", error);
      toast(error?.message || "Llogaria nuk mund të fshihej.");
    }
    return;
  }
  if (action === "delete-child") {
    if (activeRole !== "admin") return toast("Vetëm administratori mund të fshijë profile.");
    try {
      state.students = state.students.filter((student) => student.id !== studentId);
      delete state.progressByStudent[studentId];
      delete state.reportsByStudent[studentId];
      delete state.scheduleByStudent[studentId];
      delete state.planAnalysesByStudent[studentId];
      safeLocalSet("atlas-students", JSON.stringify(state.students));
      safeLocalSet("atlas-progress", JSON.stringify(state.progressByStudent));
      safeLocalSet("atlas-schedules", JSON.stringify(state.scheduleByStudent));
      safeLocalSet("atlas-reports", JSON.stringify(state.reportsByStudent));
      try { localStorage.removeItem("atlas-plan-analyses"); } catch { /* Injoro dështimet lokale të pastrimit. */ }
      if (state.currentStudent?.id === studentId) {
        state.currentStudent = state.students[0] || null;
      }
      await persistServerStateOrThrow({
        students: state.students,
        progressByStudent: state.progressByStudent,
        reportsByStudent: state.reportsByStudent,
        scheduleByStudent: state.scheduleByStudent
      });
      await deleteChildRelatedDataOnServer(studentId);
      removeChildCalendarDataLocally(studentId);
      navigate("admin");
      toast("Profili i fëmijës u fshi.");
    } catch (error) {
      console.error("Student deletion failed.", error);
      toast(error?.message || "Profili i fëmijës nuk mund të fshihej.");
    }
    return;
  }

  actions[action]?.();
}

function toggleDashboardGoal(index) {
  if (state.completedGoals.has(index)) {
    state.completedGoals.delete(index);
  } else {
    state.completedGoals.add(index);
  }
  navigate("dashboard");
}

function showStudentProfile(studentId) {
  const student = visibleStudents().find((item) => item.id === studentId);
  if (!student) return;
  activateStudent(student);
  state.studentProfileOpen = true;
  refreshDerivedState();
  navigate("students", { keepStudentProfile: true });
}

function getStudentProgress(studentId) {
  if (!state.progressByStudent[studentId]) state.progressByStudent[studentId] = [];
  return state.progressByStudent[studentId];
}

function activateStudent(student) {
  state.currentStudent = student;
  state.progressEntries = getStudentProgress(student.id);
  refreshDerivedState();
  syncContextualActivityFeed();
}

function openReportPreview(studentId) {
  const student = state.students.find((item) => item.id === studentId);
  if (!student) return;
  activateStudent(student);
  state.reportPreviewOpen = true;
  navigate("reports", { keepReportPreview: true });
}

function showReportList() {
  state.reportPreviewOpen = false;
  navigate("reports");
}

async function printReportAsPdf() {
  const report = document.getElementById("parentReport");
  const button = document.querySelector('[data-action="download-report-pdf"]');
  if (!report) return toast("Raporti nuk u gjet.");
  if (typeof window.jspdf?.jsPDF !== "function") {
    toast("Eksportuesi PDF nuk u ngarkua. Rifreskoni faqen dhe provoni përsëri.");
    return;
  }
  const safeName = (state.currentStudent?.name || "nxenesi").replace(/[^a-zA-Z0-9çëÇË_-]+/g, "-");
  const originalButtonContent = button?.innerHTML || "Shkarko PDF";
  if (button) {
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    button.innerHTML = `<span class="button-spinner" aria-hidden="true"></span> Edhe pak, po gjenerohet PDF…`;
  }
  toast("Edhe pak, po gjenerohet PDF…");
  try {
    if (document.fonts?.ready) await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const { jsPDF } = window.jspdf;
    const pdf = new jsPDF({ unit: "mm", format: "a4", orientation: "portrait", compress: true });
    drawParentReportPdf(pdf, getParentReport(state.currentStudent), state.currentStudent);
    pdf.save(`Raporti-${safeName}.pdf`);
    toast("Raporti u shkarkua si PDF.");
  } catch (error) {
    console.error("PDF export failed", error);
    toast("PDF-ja nuk mund të krijohej. Rifreskoni faqen dhe provoni përsëri.");
  } finally {
    if (button) {
      button.disabled = false;
      button.removeAttribute("aria-busy");
      button.innerHTML = originalButtonContent;
    }
  }
}

function drawParentReportPdf(pdf, reportData, student) {
  const margin = 16;
  const pageWidth = 210;
  const pageHeight = 297;
  const contentWidth = pageWidth - margin * 2;
  let y = 18;

  const addPageIfNeeded = (needed) => {
    if (y + needed <= pageHeight - 18) return;
    pdf.addPage();
    y = 18;
  };
  const writeWrapped = (text, x, width, options = {}) => {
    const lines = pdf.splitTextToSize(String(text || ""), width);
    pdf.text(lines, x, y, options);
    y += lines.length * 5;
  };

  pdf.setFillColor(232, 246, 244);
  pdf.roundedRect(margin, y, contentWidth, 31, 5, 5, "F");
  pdf.setTextColor(35, 67, 82);
  pdf.setFont("helvetica", "bold");
  pdf.setFontSize(10);
  pdf.text("PlanifikoMeAtlas", margin + 8, y + 9);
  pdf.setFontSize(17);
  pdf.text(pdf.splitTextToSize(reportData.title, contentWidth - 16), margin + 8, y + 18);
  pdf.setFont("helvetica", "normal");
  pdf.setFontSize(9);
  pdf.setTextColor(92, 111, 122);
  pdf.text(`${student.initials} · ${new Date().toLocaleDateString("sq-AL")}`, margin + 8, y + 27);
  y += 39;

  pdf.setTextColor(74, 92, 103);
  pdf.setFontSize(10);
  writeWrapped("Përmbledhje e qartë e progresit, e përgatitur për familjen.", margin, contentWidth);
  y += 3;

  const sections = [
    ["Pikat e forta", reportData.strengths],
    ["Rezultatet e arritura", reportData.achievements],
    ["Fusha që duan mbështetje", reportData.support],
    ["Aktivitete të sugjeruara në shtëpi", reportData.homeActivities]
  ];
  sections.forEach(([title, items]) => {
    const normalizedItems = Array.isArray(items) && items.length ? items : ["Nuk ka të dhëna të regjistruara."];
    const itemLines = normalizedItems.map((item) => pdf.splitTextToSize(`• ${item}`, contentWidth - 14));
    const sectionHeight = 15 + itemLines.reduce((sum, lines) => sum + lines.length * 5 + 2, 0);
    addPageIfNeeded(Math.min(sectionHeight, pageHeight - 36));
    const boxStart = y;
    pdf.setFillColor(249, 252, 251);
    pdf.setDrawColor(222, 234, 234);
    pdf.roundedRect(margin, boxStart, contentWidth, sectionHeight, 4, 4, "FD");
    y += 9;
    pdf.setTextColor(35, 67, 82);
    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(12);
    pdf.text(title, margin + 7, y);
    y += 8;
    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(10);
    pdf.setTextColor(55, 72, 82);
    itemLines.forEach((lines) => {
      pdf.text(lines, margin + 7, y);
      y += lines.length * 5 + 2;
    });
    y = Math.max(y + 5, boxStart + sectionHeight + 6);
  });

  const totalPages = pdf.getNumberOfPages();
  for (let page = 1; page <= totalPages; page += 1) {
    pdf.setPage(page);
    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(8);
    pdf.setTextColor(120, 132, 140);
    pdf.text(`Faqja ${page} nga ${totalPages}`, pageWidth - margin, pageHeight - 8, { align: "right" });
  }
}

function setReportEditMode(enabled) {
  const form = document.getElementById("parentReportEditForm");
  const paper = document.getElementById("parentReport");
  if (form) form.hidden = !enabled;
  if (paper) paper.hidden = enabled;
}

async function printParentReport() {
  const report = document.getElementById("parentReport");
  if (!report) return toast("Raporti nuk u gjet.");
  if (report.hidden) setReportEditMode(false);
  if (document.fonts?.ready) await document.fonts.ready;
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  window.print();
}

function showStudentList() {
  state.studentProfileOpen = false;
  navigate("students");
}

function createStudentProfiles(sample) {
  const shared = { ...sample, diagnosis: "Profil mësimor" };

  return [
    new Student({ ...shared, name: sample.studentName || "Maya Johnson", initials: "M.J.", age: 8, birthday: "14/03/2018", animal: "bear", learningStyle: "Përfiton nga mbështetja vizuale, frazat e shkurtra dhe rutinat e qarta." }),
    new Student({ ...shared, name: "Arion Krasniqi", initials: "A.K.", age: 9, birthday: "02/07/2017", animal: "lion", learningStyle: "Mëson mirë përmes shembujve praktikë, zgjedhjeve dhe lëvizjes së shkurtër.", immediateObjectives: ["Të ndjekë një udhëzim me dy hapa", "Të kërkojë ndihmë me një frazë të shkurtër"] }),
    new Student({ ...shared, name: "Elira Rexha", initials: "E.R.", age: 7, birthday: "21/09/2019", animal: "rabbit", learningStyle: "Përfiton nga ritmi i qetë, koha për përgjigje dhe materialet me figura.", immediateObjectives: ["Të zgjedhë mes dy aktiviteteve", "Të përfundojë rutinën e mëngjesit", "Të përdorë kartën e pushimit"] }),
    new Student({ ...shared, name: "Luan Berisha", initials: "L.B.", age: 10, birthday: "08/12/2015", animal: "fox", learningStyle: "Angazhohet më shumë me tregime, vizatim dhe detyra të ndara në hapa të vegjël.", immediateObjectives: ["Të organizojë materialet para aktivitetit", "Të përdorë orarin vizual pa kujtesë"] })
  ];
}

function migrateStudentName(student) {
  const namesByInitials = { "M.J.": "Maya Johnson", "A.K.": "Arion Krasniqi", "E.R.": "Elira Rexha", "L.B.": "Luan Berisha" };
  const realNames = {
    "Ylli i Vogël": "Maya Johnson",
    "Luani Kureshtar": "Arion Krasniqi",
    "Lepurushja e Qetë": "Elira Rexha",
    "Dhelpra Krijuese": "Luan Berisha"
  };
  const legacyName = student.name || student.nickname;
  const name = namesByInitials[student.initials] || realNames[legacyName] || legacyName || "Nxënës i ri";
  const legacyBirthdays = { "14 mars": "14/03/2018", "2 korrik": "02/07/2017", "21 shtator": "21/09/2019", "8 dhjetor": "08/12/2015" };
  return { ...student, name, nickname: name, birthday: legacyBirthdays[student.birthday] || formatBirthday(student.birthday || "") };
}

function saveStudents() {
  safeLocalSet("atlas-students", JSON.stringify(state.students));
  void persistServerState({ students: state.students });
}

window.addEventListener("storage", (event) => {
  if (event.key !== "atlas-students" || !event.newValue || !appInitialized) return;
  try {
    state.students = JSON.parse(event.newValue).map((student) => new Student(migrateStudentName(student)));
    const visible = visibleStudents();
    if (visible.length && !visible.some((student) => student.id === state.currentStudent?.id)) activateStudent(visible[0]);
    if (activeRole === "teacher" || activeRole === "admin") navigate(state.route);
    toast("Lista e nxënësve u përditësua.");
  } catch (error) {
    console.error("Student sync failed.", error);
  }
});

async function handleSubmit(event) {
  event.preventDefault();
  if (event.target.id === "planGenerationForm") {
    await generatePlan();
    return;
  }
  if (["accountIdentityForm", "accountPasswordForm"].includes(event.target.id)) {
    await saveAccountSettings(event.target);
    return;
  }
  if (event.target.id === "adminAccountForm") {
    const formData = new FormData(event.target);
    const type = String(formData.get("accountType"));
    const username = String(formData.get("username") || "").trim().toLowerCase();
    const usernameExists = Object.values(roleData)
      .flat()
      .some((account) => String(account?.username || "").toLowerCase() === username);
    if (!username) return toast("Vendosni një username.");
    if (usernameExists) return toast("Ky username ekziston tashmë. Zgjidhni një tjetër.");
    const submit = event.target.querySelector('button[type="submit"]');
    submit.disabled = true;
    let welcomeEmailSent;
    try {
      welcomeEmailSent = await createAccountOnServer({
        accountType: type,
        name: String(formData.get("name")),
        username,
        email: String(formData.get("email")),
        password: String(formData.get("password"))
      });
    } catch (error) {
      console.error("Account creation failed.", error);
      toast(error?.message || "Llogaria nuk mund të krijohej.");
      return;
    } finally {
      submit.disabled = false;
    }
    if (activeRole !== "admin") return;
    navigate("admin");
    toast(welcomeEmailSent ? "Llogaria u krijua dhe emaili u dërgua." : "Llogaria u krijua, por emaili nuk u dërgua.");
    return;
  }
  if (event.target.matches("[data-admin-link]")) {
    if (activeRole !== "admin") return toast("Vetëm administratori mund të ndryshojë caktimet.");
    const formData = new FormData(event.target);
    const student = state.students.find((item) => item.id === event.target.dataset.adminLink);
    student.teacherId = String(formData.get("teacherId"));
    student.parentId = String(formData.get("parentId"));
    saveStudents();
    syncStudentBirthdayEvent(student);
    navigate("admin");
    toast("Lidhja e fëmijës u ruajt.");
    return;
  }
  if (event.target.id === "scheduleSlotForm") {
    saveScheduleSlot(new FormData(event.target));
  }
  if (event.target.id === "calendarEventForm") {
    await saveCalendarEvent(new FormData(event.target));
  }
  if (event.target.id === "scheduleGoalAddForm") {
    event.preventDefault();
    addScheduleGoal(new FormData(event.target), event.target);
    return;
  }
  if (event.target.id === "addStudentForm") {
    if (activeRole !== "admin") return toast("Vetëm administratori mund të shtojë fëmijë.");
    addStudentProfile(new FormData(event.target));
  }
  if (event.target.id === "editStudentForm") {
    if (activeRole !== "admin") return toast("Vetëm administratori mund të ndryshojë profilet.");
    updateStudentProfile(new FormData(event.target));
  }
  if (event.target.id === "studentProfileForm") {
    saveStudentProfile(new FormData(event.target));
  }
  if (event.target.id === "parentReportEditForm") {
    saveParentReport(new FormData(event.target));
  }
  if (event.target.id === "teachingMaterialForm") {
    await addTeachingMaterial(event.target, new FormData(event.target));
  }
  if (event.target.id === "chatForm") {
    sendCoachMessage(document.getElementById("chatInput").value);
  }
  if (event.target.id === "progressForm") {
    addProgressEntry(new FormData(event.target));
  }
}

function handleInput(event) {
  if (event.target.matches("[data-dashboard-goal]")) {
    const index = Number(event.target.dataset.dashboardGoal);
    state.currentStudent.immediateObjectives[index] = event.target.textContent.trim();
    return;
  }

  if (event.target.matches("input[type='range']")) {
    event.target.nextElementSibling.textContent = `${event.target.value}%`;
  }
}

function handleChange(event) {
  if (event.target.id === "progressHistoryFilter") {
    state.progressHistoryStudentId = event.target.value;
    navigate("progress");
    return;
  }
  if (event.target.matches("[data-schedule-date-picker]")) {
    selectScheduleDate(event.target.value);
    return;
  }
  if (event.target.id === "fileUpload") {
    const file = event.target.files[0];
    if (file) readPlanFile(file);
  }
}

function navigate(route, options = {}) {
  if (route === "students" && !options.keepStudentProfile) state.studentProfileOpen = false;
  if (route === "reports" && !options.keepReportPreview) state.reportPreviewOpen = false;
  state.route = route;
  syncAtlasWidgetVisibility();
  sidebar.classList.remove("open");
  renderNavigation();
  const routeLabel = routes.find(([id]) => id === route)?.[2] || "Paneli";
  pageTitle.textContent = routeLabel;
  root.innerHTML = renderRoute(route);
  root.classList.remove("fade-in");
  requestAnimationFrame(() => root.classList.add("fade-in"));
  attachRouteBehaviors(route);
  focusElementSafely(document.getElementById("mainContent"));
}

function renderRoute(route) {
  refreshDerivedState();
  const dashboardSession = {
    activeRole,
    activeUser,
    visibleStudentCount: visibleStudents().length
  };
  const renderers = {
    admin: renderAdmin,
    dashboard: () => renderDashboard(state, dashboardSession),
    students: renderStudents,
    upload: renderUpload,
    tools: renderTools,
    schedules: renderSchedule,
    boards: renderCommunicationBoards,
    progress: () => activeRole === "parent" ? renderParentProgress() : renderProgress(),
    reports: () => activeRole === "parent" ? renderParentReports() : renderReports(),
    coach: renderCoach,
    settings: renderSettings
  };
  return renderers[route]?.() || renderDashboard(state, dashboardSession);
}

function visibleStudents() {
  if (activeRole === "teacher") return state.students.filter((student) => student.teacherId === activeUser.id);
  if (activeRole === "parent") return state.students.filter((student) => student.parentId === activeUser.id);
  return state.students;
}

function syncAtlasWidgetVisibility() {
  const widget = document.querySelector(".atlas-guide-widget");
  if (!widget) return;
  const chatOpen = activeRole === "teacher" && state.route === "coach";
  widget.classList.toggle("hidden", activeRole !== "teacher");
  widget.classList.toggle("is-chat-open", chatOpen);
  setBooleanAttribute(widget, "inert", activeRole !== "teacher" || chatOpen);
  widget.setAttribute("aria-hidden", String(activeRole !== "teacher" || chatOpen));
}

function evaluationLabel(type) {
  return type === "SPECIAL_ACTIVITIES" ? "Aktivitete të veçanta" : "Vlerësim standard";
}

function saveRoleData() {
  replaceRoleData(roleData);
}

function renderAdmin() {
  return `
    <section class="dashboard-stats">
      <article class="stat-card"><span>Mësues aktivë</span><strong>${roleData.teachers.length}</strong></article>
      <article class="stat-card"><span>Prindër aktivë</span><strong>${roleData.parents.length}</strong></article>
      <article class="stat-card"><span>Fëmijë aktivë</span><strong>${state.students.length}</strong></article>
    </section>
    <section class="admin-role-grid">
      <form class="glass-card" id="adminAccountForm" autocomplete="off"><p class="eyebrow">Llogari e re</p><h2>Krijo llogari</h2>
        ${field("Roli", `<select name="accountType" required><option value="" selected disabled>Zgjidhni rolin</option><option value="teachers">Mësues</option><option value="parents">Prind</option></select>`)}
        ${field("Emri", `<input name="name" required />`)}${field("Username", `<input name="username" required autocomplete="off" />`)}${field("Email", `<input name="email" type="email" required />`)}${field("Fjalëkalimi fillestar", `<input name="password" type="password" autocomplete="new-password" minlength="6" required />`)}
        <button class="primary-button" type="submit">Krijo llogarinë</button>
        <p class="admin-email-note">Përdoruesi hyn me username dhe fjalëkalimin që caktoni këtu.</p>
      </form>
      <section class="glass-card"><p class="eyebrow">Profile aktive</p><h2>Mësuesit dhe prindërit</h2>
        ${[...roleData.teachers.map((x) => ({...x,type:"teachers",roleLabel:"Mësues"})), ...roleData.parents.map((x) => ({...x,type:"parents",roleLabel:"Prind"}))].map((person) => `<div class="admin-person-row"><span><strong>${escapeHtml(person.name)}</strong><small>${escapeHtml(person.roleLabel)} · ${escapeHtml(person.username || "")}</small></span><button class="danger-button" data-action="delete-account" data-account-type="${person.type}" data-account-id="${person.id}">Fshi</button></div>`).join("")}
      </section>
    </section>
    <section class="glass-card"><div class="card-header"><div><p class="eyebrow">Lidhjet</p><h2>Cakto mësuesin dhe prindin për çdo fëmijë</h2></div><button class="primary-button" data-action="open-add-student">+ Shto fëmijë</button></div>
      ${state.students.map((student) => `<form class="admin-link-row" data-admin-link="${student.id}"><span class="admin-student-summary"><strong>${escapeHtml(student.name)}</strong><small>${evaluationLabel(student.evaluationType)}</small></span><select name="teacherId"><option value="">Pa mësues</option>${roleData.teachers.map((person) => `<option value="${person.id}" ${student.teacherId === person.id ? "selected" : ""}>${escapeHtml(person.name)}</option>`).join("")}</select><select name="parentId"><option value="">Pa prind</option>${roleData.parents.map((person) => `<option value="${person.id}" ${student.parentId === person.id ? "selected" : ""}>${escapeHtml(person.name)}</option>`).join("")}</select><button class="secondary-button" type="button" data-action="edit-admin-student" data-student-id="${student.id}">Ndrysho</button><button class="secondary-button" type="submit">Ruaj lidhjen</button><button class="danger-button" type="button" data-action="delete-child" data-student-id="${student.id}">Fshi</button></form>`).join("")}
    </section>`;
}

function attachRouteBehaviors(route) {
  if (route === "upload") attachUploadZone();
  if (route === "coach") scrollChatToBottom();
  if (route === "boards") attachCommunicationModuleApi();
}

async function attachCommunicationModuleApi() {
  const frame = document.querySelector(".communication-module-frame");
  if (!frame) return;

  const resizeFrameToContent = () => {
    const frameDocument = frame.contentDocument;
    if (!frameDocument) return;

    const contentHeight = Math.max(
      frameDocument.documentElement?.scrollHeight || 0,
      frameDocument.body?.scrollHeight || 0,
      window.innerHeight - 144
    );
    frame.style.height = `${contentHeight}px`;
  };

  frame.addEventListener("load", () => {
    resizeFrameToContent();

    const frameDocument = frame.contentDocument;
    if (!frameDocument || typeof ResizeObserver === "undefined") return;

    const contentObserver = new ResizeObserver(resizeFrameToContent);
    contentObserver.observe(frameDocument.documentElement);
    if (frameDocument.body) contentObserver.observe(frameDocument.body);
  }, { once: true });

  const moduleSrc = String(frame.dataset.moduleSrc || "").trim();
  if (!moduleSrc) {
    frame.replaceWith(Object.assign(document.createElement("p"), {
      className: "glass-card",
      textContent: "Tabela e komunikimit nuk mund të ngarkohet. Rifreskoni faqen dhe provoni përsëri."
    }));
    return;
  }

  const cacheBust = moduleSrc.includes("?") ? "&" : "?";
  frame.src = `${moduleSrc}${cacheBust}ts=${Date.now()}`;
}

function renderStudents() {
  if (!state.studentProfileOpen) return renderStudentList();

  const student = state.currentStudent;
  return `
    <button class="student-back-button" type="button" data-action="back-student-list">← Kthehu te lista</button>
    <section class="glass-card profile-top private-profile-header">
      <div class="animal-avatar animal-avatar-large" aria-hidden="true">${animalIcon(student.animal)}</div>
      <div class="private-profile-copy">
        <p class="eyebrow">Profil privat i nxënësit</p>
        <h2>${escapeHtml(student.name)} <span>${escapeHtml(student.initials)}</span></h2>
        <p>${student.learningStyle}</p>
        <div class="badge-row">
          <span class="badge">Mosha: ${studentAgeLabel(student.age)}</span>
          <span class="badge">Ditëlindja: ${student.birthday}</span>
          <span class="badge">Adresa: ${escapeHtml(student.address || "Nuk është shënuar")}</span>
          <span class="badge">Kontakti: ${escapeHtml(student.contactNumber || "Nuk është shënuar")}</span>
          <span class="badge">Objektiva aktuale: ${student.immediateObjectives.length}</span>
          <span class="badge">${evaluationLabel(student.evaluationType)}</span>
        </div>
      </div>
    </section>
    <section class="profile-grid">
      ${activeRole === "teacher" ? renderEditableStudentFields(student) : `
        ${profileCard("Pikat e forta", student.strengths)}
        ${profileCard("Sfidat", student.challenges)}
        ${profileCard("Aktivitetet që e motivojnë më shumë", student.reinforcers)}
        ${profileCard("Alergjitë", student.allergies)}
        ${profileCard("Metodat e komunikimit", [student.communication, ...student.speechGoals])}
      `}
    </section>
    <section class="glass-card">
      <div class="card-header">
        <h3>Kohështrirja e objektivave</h3>
        <button class="text-button" data-route="progress">Regjistro progres</button>
      </div>
      <div class="timeline">
        ${[...student.immediateObjectives, ...student.longTermObjectives, ...student.completedGoals].map((goal, index) => `
          <div class="timeline-item">
            <div><strong>${index < student.immediateObjectives.length ? "I menjëhershëm" : index < student.immediateObjectives.length + student.longTermObjectives.length ? "Afatgjatë" : "I përfunduar"}</strong><p>${goal}</p></div>
          </div>
        `).join("")}
      </div>
    </section>
  `;
}

function renderStudentList() {
  const students = visibleStudents();
  return `
    <section class="student-list-heading">
      <div>
        <p class="eyebrow">Profilet e klasës</p>
        <h2>Profilet e nxënësve</h2>
        <p>Zgjidhni emrin e nxënësit për të hapur profilin e plotë.</p>
      </div>
      <div class="student-list-actions"><span class="privacy-badge">Vetëm profilet e caktuara nga administratori</span></div>
    </section>
    <section class="student-preview-grid" aria-label="Lista e profileve të nxënësve">
      ${students.map((student) => `
        <button
          class="student-preview-card"
          type="button"
          data-action="open-student-profile"
          data-student-id="${student.id}"
          aria-label="Hap profilin e ${escapeHtml(student.name)}, ${escapeHtml(student.initials)}"
        >
          <span class="animal-avatar" aria-hidden="true">${animalIcon(student.animal)}</span>
          <span class="student-preview-name">${escapeHtml(student.name)}</span>
          <span class="student-preview-initials">${student.initials}</span>
          <span class="student-preview-facts">
            <span><strong>Mosha</strong>${studentAgeLabel(student.age)}</span>
            <span><strong>Ditëlindja</strong>${student.birthday}</span>
            <span><strong>Objektiva</strong>${student.immediateObjectives.length}</span>
            <span><strong>Vlerësimi</strong>${evaluationLabel(student.evaluationType)}</span>
          </span>
        </button>
      `).join("")}
    </section>
  `;
}

function openAddStudentModal() {
  if (activeRole !== "admin") return toast("Vetëm administratori mund të shtojë fëmijë.");
  const animals = [
    ["bear", "Ariu"],
    ["lion", "Luani"],
    ["rabbit", "Lepuri"],
    ["fox", "Dhelpra"],
    ["cat", "Macja"],
    ["owl", "Bufi"],
    ["panda", "Panda"],
    ["turtle", "Breshka"]
  ];

  openModal("Profil i ri", "Shto profil nxënësi", `
    <form id="addStudentForm" class="student-add-form">
      <div class="student-add-fields">
        ${field("Emri i plotë", `<input name="name" placeholder="P.sh. Arta Krasniqi" maxlength="80" required />`)}
        ${field("Mosha (opsionale)", `<input name="age" type="number" min="3" max="18" />`)}
        ${field("Ditëlindja (opsionale)", `<input name="birthday" type="text" inputmode="numeric" placeholder="dd/mm/yyyy" pattern="(?:0[1-9]|[12][0-9]|3[01])/(?:0[1-9]|1[0-2])/[0-9]{4}" />`)}
        ${field("Adresa", `<input name="address" maxlength="160" placeholder="P.sh. Rr. Dëshmorët e Kombit, Prishtinë" />`)}
        ${field("Numri kontaktues", `<input name="contactNumber" inputmode="tel" maxlength="40" placeholder="P.sh. 044 123 456" />`)}
      </div>
      <fieldset class="animal-picker">
        <legend>Zgjidh ikonën e kafshës</legend>
        <div class="animal-choice-grid">
          ${animals.map(([value, label], index) => `
            <label class="animal-choice">
              <input type="radio" name="animal" value="${value}" ${index === 0 ? "checked" : ""} />
              <span class="animal-avatar" aria-hidden="true">${animalIcon(value)}</span>
              <span>${label}</span>
            </label>
          `).join("")}
        </div>
      </fieldset>
      <fieldset class="evaluation-track-picker">
        <legend>Lloji i vlerësimit</legend>
        <label class="evaluation-track-option">
          <input type="radio" name="evaluationType" value="STANDARD" checked />
          <span><strong>Vlerësim i Vazhdueshëm (Lëndë Standarde)</strong><small>Matematikë, shkencë, gjuhë dhe lëndë të tjera.</small></span>
        </label>
        <label class="evaluation-track-option">
          <input type="radio" name="evaluationType" value="SPECIAL_ACTIVITIES" />
          <span><strong>Aktivitete të Veçanta (Plan Individual)</strong><small>Objektiva zhvillimore të personalizuara dhe PIA/IEP.</small></span>
        </label>
      </fieldset>
      ${field("Mësuesi përgjegjës (opsional)", `<select name="teacherId"><option value="">Caktojeni më vonë</option>${roleData.teachers.map((teacher) => `<option value="${teacher.id}">${escapeHtml(teacher.name)}</option>`).join("")}</select>`)}
      ${field("Objektivat aktuale (opsionale)", `<textarea name="objectives" rows="5" placeholder="Shkruani një objektiv për çdo rresht"></textarea>`)}
      ${field("Alergjitë", `<textarea name="allergies" rows="3" placeholder="Shkruani një alergji për çdo rresht; lëreni bosh nëse nuk ka"></textarea>`)}
      <p class="student-add-note">Emri përdoret në profilin e nxënësit dhe në materialet e lidhura me të.</p>
      <button class="primary-button" type="submit">Ruaj profilin</button>
    </form>
  `);
}

function openEditStudentModal(studentId) {
  if (activeRole !== "admin") return toast("Vetëm administratori mund të ndryshojë profilet.");
  const student = state.students.find((item) => item.id === studentId);
  if (!student) return toast("Profili nuk u gjet.");
  const animals = [["bear", "Ariu"], ["lion", "Luani"], ["rabbit", "Lepuri"], ["fox", "Dhelpra"], ["cat", "Macja"], ["owl", "Bufi"], ["panda", "Panda"], ["turtle", "Breshka"]];
  const birthday = /^\d{2}\/\d{2}\/\d{4}$/.test(student.birthday) ? student.birthday : "";
  const evaluationType = student.evaluationType === "SPECIAL_ACTIVITIES" ? "SPECIAL_ACTIVITIES" : "STANDARD";

  openModal("Ndrysho profilin", `Ndrysho ${escapeHtml(student.name)}`, `
    <form id="editStudentForm" class="student-add-form">
      <input type="hidden" name="studentId" value="${student.id}" />
      <div class="student-add-fields">
        ${field("Emri i plotë", `<input name="name" value="${escapeHtml(student.name)}" maxlength="80" required />`)}
        ${field("Mosha (opsionale)", `<input name="age" type="number" min="3" max="18" value="${Number.isFinite(Number(student.age)) ? student.age : ""}" />`)}
        ${field("Ditëlindja (opsionale)", `<input name="birthday" type="text" inputmode="numeric" value="${birthday}" placeholder="dd/mm/yyyy" pattern="(?:0[1-9]|[12][0-9]|3[01])/(?:0[1-9]|1[0-2])/[0-9]{4}" />`)}
        ${field("Adresa", `<input name="address" value="${escapeHtml(student.address || "")}" maxlength="160" />`)}
        ${field("Numri kontaktues", `<input name="contactNumber" inputmode="tel" value="${escapeHtml(student.contactNumber || "")}" maxlength="40" />`)}
      </div>
      <fieldset class="animal-picker"><legend>Ikona e kafshës</legend><div class="animal-choice-grid">
        ${animals.map(([value, label]) => `<label class="animal-choice"><input type="radio" name="animal" value="${value}" ${student.animal === value ? "checked" : ""} /><span class="animal-avatar" aria-hidden="true">${animalIcon(value)}</span><span>${label}</span></label>`).join("")}
      </div></fieldset>
      <fieldset class="evaluation-track-picker"><legend>Lloji i vlerësimit</legend>
        <label class="evaluation-track-option"><input type="radio" name="evaluationType" value="STANDARD" ${evaluationType === "STANDARD" ? "checked" : ""} /><span><strong>Vlerësim i Vazhdueshëm (Lëndë Standarde)</strong></span></label>
        <label class="evaluation-track-option"><input type="radio" name="evaluationType" value="SPECIAL_ACTIVITIES" ${evaluationType === "SPECIAL_ACTIVITIES" ? "checked" : ""} /><span><strong>Aktivitete të Veçanta (Plan Individual)</strong></span></label>
      </fieldset>
      ${field("Mësuesi përgjegjës (opsional)", `<select name="teacherId"><option value="">Pa mësues</option>${roleData.teachers.map((teacher) => `<option value="${teacher.id}" ${student.teacherId === teacher.id ? "selected" : ""}>${escapeHtml(teacher.name)}</option>`).join("")}</select>`)}
      ${field("Objektivat aktuale (opsionale)", `<textarea name="objectives" rows="5">${escapeHtml(student.immediateObjectives.join("\n"))}</textarea>`)}
      ${field("Alergjitë (opsionale)", `<textarea name="allergies" rows="3">${escapeHtml((student.allergies || []).filter((item) => item !== "Nuk janë shënuar alergji").join("\n"))}</textarea>`)}
      <button class="primary-button" type="submit">Ruaj ndryshimet</button>
    </form>
  `);
}

function updateStudentProfile(formData) {
  const student = state.students.find((item) => item.id === String(formData.get("studentId")));
  if (!student) return toast("Profili nuk u gjet.");
  const lines = (name) => String(formData.get(name) || "").split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
  student.name = String(formData.get("name") || student.name).trim();
  student.nickname = student.name;
  student.initials = initials(student.name);
  student.age = Number(formData.get("age")) || "Nuk është shënuar";
  student.birthday = formatBirthday(String(formData.get("birthday") || ""));
  student.address = String(formData.get("address") || "").trim() || "Nuk është shënuar";
  student.contactNumber = String(formData.get("contactNumber") || "").trim() || "Nuk është shënuar";
  student.animal = String(formData.get("animal") || student.animal);
  student.evaluationType = String(formData.get("evaluationType") || "STANDARD");
  student.teacherId = String(formData.get("teacherId") || "");
  student.immediateObjectives = lines("objectives");
  student.allergies = lines("allergies");
  if (!student.allergies.length) student.allergies = ["Nuk janë shënuar alergji"];
  saveStudents();
  syncStudentBirthdayEvent(student);
  if (state.currentStudent?.id === student.id) activateStudent(student);
  closeModal();
  navigate("admin");
  toast("Të dhënat e nxënësit u përditësuan.");
}

function addStudentProfile(formData) {
  if (activeRole !== "admin") return toast("Vetëm administratori mund të shtojë fëmijë.");
  const objectives = String(formData.get("objectives") || "")
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean);
  const allergies = String(formData.get("allergies") || "")
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean);

  const student = new Student({
    name: String(formData.get("name") || "").trim(),
    initials: initials(String(formData.get("name") || "Nxënës")),
    age: Number(formData.get("age")) || "Nuk është shënuar",
    birthday: formatBirthday(String(formData.get("birthday") || "")),
    address: String(formData.get("address") || "").trim() || "Nuk është shënuar",
    contactNumber: String(formData.get("contactNumber") || "").trim() || "Nuk është shënuar",
    animal: String(formData.get("animal") || "bear"),
    evaluationType: String(formData.get("evaluationType") || "STANDARD"),
    teacherId: String(formData.get("teacherId") || ""),
    learningStyle: "Profili mësimor mund të plotësohet me mbështetje praktike dhe rutina të qarta.",
    diagnosis: "Profil mësimor",
    communicationAbilities: "Përfiton nga udhëzimet e qarta dhe mbështetja vizuale.",
    immediateObjectives: objectives,
    allergies: allergies.length ? allergies : ["Nuk janë shënuar alergji"],
    longTermObjectives: [],
    strengths: ["Pikat e forta do të plotësohen nga mësuesja"],
    challenges: ["Nevojat praktike do të plotësohen nga mësuesja"],
    preferredReinforcers: ["Përforcuesit do të plotësohen nga mësuesja"],
    behaviorTriggers: ["Shkaktarët do të plotësohen nga mësuesja"]
  });

  state.students.push(student);
  saveStudents();
  syncStudentBirthdayEvent(student);
  state.scheduleByStudent[student.id] = createInitialSchedule();
  state.progressByStudent[student.id] = [];
  state.reportsByStudent[student.id] = {};
  activateStudent(student);
  state.studentProfileOpen = false;
  state.activity.unshift({ title: "U shtua profil i ri", detail: `Profili i ${student.name} u krijua.` });
  closeModal();
  navigate(activeRole === "admin" ? "admin" : "students");
  toast("Profili i ri u shtua.");
}

function formatBirthday(value) {
  const clean = value.trim();
  if (!clean) return "Nuk është shënuar";
  const iso = clean.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return `${iso[3]}/${iso[2]}/${iso[1]}`;
  return clean;
}

function studentAgeLabel(age) {
  return Number.isFinite(Number(age)) ? `${age} vjeç` : "Nuk është shënuar";
}

function animalIcon(type) {
  const icons = {
    bear: `<svg viewBox="0 0 64 64"><circle class="animal-ear" cx="17" cy="17" r="10"/><circle class="animal-ear" cx="47" cy="17" r="10"/><circle class="animal-face" cx="32" cy="34" r="24"/><circle class="animal-eye" cx="24" cy="31" r="2.5"/><circle class="animal-eye" cx="40" cy="31" r="2.5"/><ellipse class="animal-muzzle" cx="32" cy="42" rx="10" ry="8"/><path class="animal-nose" d="M28 39h8l-4 4Z"/><path class="animal-smile" d="M32 43v3m0 0c-3 0-5 1-6 3m6-3c3 0 5 1 6 3"/></svg>`,
    lion: `<svg viewBox="0 0 64 64"><circle class="lion-mane" cx="32" cy="32" r="29"/><circle class="animal-ear" cx="17" cy="19" r="8"/><circle class="animal-ear" cx="47" cy="19" r="8"/><circle class="animal-face" cx="32" cy="33" r="21"/><circle class="animal-eye" cx="24" cy="31" r="2.5"/><circle class="animal-eye" cx="40" cy="31" r="2.5"/><ellipse class="animal-muzzle" cx="32" cy="41" rx="9" ry="7"/><path class="animal-nose" d="M28 38h8l-4 5Z"/></svg>`,
    rabbit: `<svg viewBox="0 0 64 64"><ellipse class="rabbit-ear" cx="22" cy="15" rx="8" ry="17" transform="rotate(-10 22 15)"/><ellipse class="rabbit-ear" cx="42" cy="15" rx="8" ry="17" transform="rotate(10 42 15)"/><circle class="animal-face" cx="32" cy="38" r="22"/><circle class="animal-eye" cx="24" cy="36" r="2.5"/><circle class="animal-eye" cx="40" cy="36" r="2.5"/><path class="rabbit-nose" d="M29 42h6l-3 4Z"/><path class="animal-smile" d="M32 46v3m0 0-5 3m5-3 5 3"/></svg>`,
    fox: `<svg viewBox="0 0 64 64"><path class="fox-head" d="M7 12 22 20c6-4 14-4 20 0l15-8-5 25c-2 14-10 22-20 22S14 51 12 37Z"/><path class="fox-cheek" d="M13 34c8 2 14 8 19 20 5-12 11-18 19-20-2 15-9 23-19 23S15 49 13 34Z"/><circle class="animal-eye" cx="24" cy="34" r="2.5"/><circle class="animal-eye" cx="40" cy="34" r="2.5"/><path class="animal-nose" d="M28 45h8l-4 5Z"/></svg>`,
    cat: `<svg viewBox="0 0 64 64"><path class="cat-head" d="m10 15 14 7c5-3 11-3 16 0l14-7-3 25c-2 12-9 19-19 19S15 52 13 40Z"/><circle class="animal-eye" cx="24" cy="35" r="2.5"/><circle class="animal-eye" cx="40" cy="35" r="2.5"/><path class="rabbit-nose" d="M29 43h6l-3 4Z"/><path class="animal-smile" d="M32 47v3m-4-6-10-2m10 5-10 2m18-5 10-2m-10 5 10 2"/></svg>`,
    owl: `<svg viewBox="0 0 64 64"><path class="owl-body" d="M12 27C12 13 20 6 32 6s20 7 20 21v25l-8-5-12 10-12-10-8 5Z"/><circle class="owl-eye-bg" cx="23" cy="28" r="10"/><circle class="owl-eye-bg" cx="41" cy="28" r="10"/><circle class="animal-eye" cx="23" cy="28" r="3"/><circle class="animal-eye" cx="41" cy="28" r="3"/><path class="owl-beak" d="m28 37 4 6 4-6Z"/></svg>`,
    panda: `<svg viewBox="0 0 64 64"><circle class="panda-ear" cx="17" cy="17" r="10"/><circle class="panda-ear" cx="47" cy="17" r="10"/><circle class="panda-face" cx="32" cy="34" r="24"/><ellipse class="panda-patch" cx="23" cy="31" rx="7" ry="9" transform="rotate(25 23 31)"/><ellipse class="panda-patch" cx="41" cy="31" rx="7" ry="9" transform="rotate(-25 41 31)"/><circle class="panda-eye" cx="24" cy="31" r="2"/><circle class="panda-eye" cx="40" cy="31" r="2"/><path class="animal-nose" d="M28 42h8l-4 5Z"/></svg>`,
    turtle: `<svg viewBox="0 0 64 64"><ellipse class="turtle-shell" cx="31" cy="35" rx="22" ry="17"/><circle class="turtle-head" cx="53" cy="34" r="9"/><circle class="animal-eye" cx="56" cy="32" r="1.8"/><circle class="turtle-leg" cx="18" cy="51" r="5"/><circle class="turtle-leg" cx="42" cy="51" r="5"/><path class="turtle-pattern" d="m20 25 11-6 11 6v13l-11 7-11-7Zm0 0-9 7m31-7 10 7M20 38l-8 5m30-5 8 5"/></svg>`
  };
  return icons[type] || icons.bear;
}

function profileCard(title, items) {
  return `
    <article class="profile-card">
      <h3>${title}</h3>
      <ul class="clean-list">${items.map((item) => `<li><span class="status-dot"></span>${item}</li>`).join("")}</ul>
    </article>
  `;
}

function renderEditableStudentFields(student) {
  const rows = (items) => escapeHtml((items || []).join("\n"));
  const birthday = /^\d{2}\/\d{2}\/\d{4}$/.test(student.birthday) ? student.birthday : "";
  return `
    <form id="studentProfileForm" class="student-profile-edit-form">
      <p class="profile-edit-note">Mësuesi mund të përditësojë të dhënat e profilit, por nuk mund të krijojë profile të reja. Shkruani një element për çdo rresht aty ku duhet.</p>
      ${field("Emri i plotë", `<input name="name" maxlength="80" value="${escapeHtml(student.name)}" required />`)}
      ${field("Mosha", `<input name="age" type="number" min="3" max="18" value="${Number.isFinite(Number(student.age)) ? student.age : ""}" />`)}
      ${field("Ditëlindja", `<input name="birthday" type="text" inputmode="numeric" value="${birthday}" placeholder="dd/mm/yyyy" pattern="(?:0[1-9]|[12][0-9]|3[01])/(?:0[1-9]|1[0-2])/[0-9]{4}" />`)}
      ${field("Adresa", `<input name="address" maxlength="160" value="${escapeHtml(student.address || "")}" />`)}
      ${field("Numri kontaktues", `<input name="contactNumber" inputmode="tel" maxlength="40" value="${escapeHtml(student.contactNumber || "")}" />`)}
      ${field("Objektivat aktuale", `<textarea name="objectives" rows="4">${rows(student.immediateObjectives)}</textarea>`)}
      ${field("Pikat e forta", `<textarea name="strengths" rows="4" required>${rows(student.strengths)}</textarea>`)}
      ${field("Sfidat", `<textarea name="challenges" rows="4" required>${rows(student.challenges)}</textarea>`)}
      ${field("Aktivitetet që e motivojnë më shumë", `<textarea name="reinforcers" rows="4" required>${rows(student.reinforcers)}</textarea>`)}
      ${field("Alergjitë", `<textarea name="allergies" rows="4" required>${rows(student.allergies)}</textarea>`)}
      ${field("Metodat e komunikimit", `<textarea name="communicationMethods" rows="4" required>${rows([student.communication, ...student.speechGoals])}</textarea>`)}
      <button class="primary-button" type="submit">Ruaj ndryshimet</button>
    </form>
  `;
}

function linesFrom(formData, name) {
  return String(formData.get(name) || "").split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
}

function saveStudentProfile(formData) {
  if (activeRole !== "teacher") {
    toast("Vetëm mësuesit mund ta ndryshojnë profilin e nxënësit.");
    return;
  }
  const student = state.currentStudent;
  const communicationMethods = linesFrom(formData, "communicationMethods");
  student.name = String(formData.get("name") || student.name).trim() || student.name;
  student.nickname = student.name;
  student.initials = initials(student.name);
  student.age = Number(formData.get("age")) || "Nuk është shënuar";
  student.birthday = formatBirthday(String(formData.get("birthday") || ""));
  student.address = String(formData.get("address") || "").trim() || "Nuk është shënuar";
  student.contactNumber = String(formData.get("contactNumber") || "").trim() || "Nuk është shënuar";
  student.immediateObjectives = linesFrom(formData, "objectives");
  student.strengths = linesFrom(formData, "strengths");
  student.challenges = linesFrom(formData, "challenges");
  student.reinforcers = linesFrom(formData, "reinforcers");
  student.allergies = linesFrom(formData, "allergies");
  if (!student.allergies.length) student.allergies = ["Nuk janë shënuar alergji"];
  student.communication = communicationMethods[0] || "Nuk është specifikuar";
  student.speechGoals = communicationMethods.slice(1);
  saveStudents();
  syncStudentBirthdayEvent(student);
  refreshDerivedState();
  navigate("students", { keepStudentProfile: true });
  toast("Profili i nxënësit u ruajt.");
}

function renderUpload() {
  return `
    <form class="glass-card" id="planGenerationForm">
      <p class="eyebrow">Lexuesi i PIA / IEP</p>
      <h2>Ngarko planin e nxënësit</h2>
      <p>Mbështet PDF, DOCX, TXT, MD dhe CSV. Të dhënat personale dhe termat mjekësorë filtrohen para analizimit.</p>
      <div class="upload-zone" id="uploadZone">
        <div>
          <strong>Lësho këtu një skedar ose zgjidhe nga pajisja</strong>
          <p>Emri i skedarit nuk përdoret kurrë si emër nxënësi.</p>
          <input id="fileUpload" type="file" accept=".pdf,.docx,.txt,.md,.csv,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain" aria-label="Zgjidh skedarin e planit" />
          <small id="selectedPlanFile">${state.uploadedPlanFileName ? `U zgjodh: ${escapeHtml(state.uploadedPlanFileName)}` : "Asnjë skedar i zgjedhur"}</small>
        </div>
      </div>
      <div class="toolbar">
        <button class="primary-button" type="submit">Analizo planin e nxënësit</button>
        <button class="secondary-button" type="button" data-route="students">Hap profilin aktual</button>
      </div>
    </form>
    <section id="parserOutput" aria-live="polite"></section>
  `;
}

function renderTools() {
  return `
    <section class="student-list-heading material-library-heading">
      <div><p class="eyebrow">Burimet e klasës</p><h2>Biblioteka e Materialeve</h2><p>Shfletoni, filtroni dhe menaxhoni materialet e ruajtura.</p></div>
    </section>
    ${activeRole === "teacher" ? renderTeachingMaterialManager() : ""}
    ${renderTeachingMaterialLibrary()}
  `;
}

function renderTeachingMaterialManager() {
  return `
    <section class="glass-card teaching-material-manager">
      <p class="eyebrow">Biblioteka e Materialeve</p>
      <h2>Shto material mësimor</h2>
      <p>Ngarkoni video, PDF, Word ose udhëzues tekstual; mund të shtoni edhe lidhje nga YouTube ose Vimeo.</p>
      <form id="teachingMaterialForm" class="teaching-material-form">
        ${field("Titulli", `<input name="title" maxlength="100" required />`)}
        ${field("Lloji", `<select name="type"><option value="video">Video</option><option value="document">Dokument ose skenar</option><option value="interactive">Material interaktiv</option></select>`)}
        ${field("Kategoria", `<input name="category" placeholder="P.sh. Komunikim" required />`)}
        ${field("Mësimi", `<input name="lesson" placeholder="P.sh. Larja e duarve" required />`)}
        ${field("Objektivi / nxënësi", `<select name="studentId"><option value="">Për gjithë klasën</option>${visibleStudents().map((student) => `<option value="${student.id}">${escapeHtml(student.name)}</option>`).join("")}</select>`)}
        ${field("Lidhja e materialit", `<input name="url" type="url" placeholder="https://youtube.com/... ose https://..." />`)}
        ${field("Ose ngarko skedar", `<input name="file" type="file" accept="video/*,.pdf,.doc,.docx,.txt,.ppt,.pptx" />`)}
        <button class="primary-button" type="submit">Ruaj materialin</button>
      </form>
    </section>
  `;
}

function renderTeachingMaterialLibrary() {
  const categories = [...new Set(state.teachingMaterials.map((material) => material.category).filter(Boolean))];
  return `
    <section class="glass-card">
      <div class="card-header"><div><p class="eyebrow">Të organizuara sipas mësimit</p><h2>Biblioteka e Materialeve</h2></div></div>
      <div class="material-library-filters">
        ${field("Kërko", `<input id="materialLibrarySearch" type="search" placeholder="Kërko sipas titullit ose mësimit..." />`)}
        ${field("Lloji", `<select id="materialLibraryType"><option value="All">Të gjitha</option><option value="video">Video</option><option value="document">Dokumente</option><option value="interactive">Interaktive</option></select>`)}
        ${field("Kategoria", `<select id="materialLibraryCategory"><option value="All">Të gjitha</option>${categories.map((category) => `<option value="${escapeHtml(category)}">${escapeHtml(category)}</option>`).join("")}</select>`)}
      </div>
      <div class="teaching-material-grid" id="materialLibraryGrid">${state.teachingMaterials.length ? state.teachingMaterials.map(renderTeachingMaterialCard).join("") : `<div class="empty-material-library"><p>Ende nuk është shtuar asnjë material.</p></div>`}</div>
    </section>`;
}

function renderTeachingMaterialCard(material) {
  const student = state.students.find((item) => item.id === material.studentId);
  const target = student ? student.name : "Gjithë klasa";
  return `<article class="teaching-material-card">
    <div><span class="badge">${escapeHtml(material.category)}</span><span class="badge">${escapeHtml(target)}</span></div>
    <h3>${escapeHtml(material.title)}</h3><p>${escapeHtml(material.lesson)}</p>
    ${renderMaterialPreview(material)}
    <div class="toolbar"><a class="secondary-button" href="${escapeHtml(material.source)}" ${material.type === "document" ? "download" : "target=\"_blank\" rel=\"noopener\""}>${material.type === "document" ? "Shiko / shkarko" : "Hap materialin"}</a>${activeRole === "teacher" ? `<button class="text-button" type="button" data-action="remove-teaching-material" data-material-id="${material.id}">Fshi</button>` : ""}</div>
  </article>`;
}

function renderMaterialPreview(material) {
  if (material.type !== "video") return `<div class="document-preview"><strong>${material.type === "interactive" ? "Material interaktiv" : "Dokument"}</strong><small>${escapeHtml(material.fileName || "Lidhje e jashtme")}</small></div>`;
  const embed = videoEmbedUrl(material.source);
  if (embed) return `<iframe class="material-video" src="${escapeHtml(embed)}" title="${escapeHtml(material.title)}" loading="lazy" allowfullscreen></iframe>`;
  return `<video class="material-video" src="${escapeHtml(material.source)}" controls preload="metadata"></video>`;
}

function videoEmbedUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.includes("youtu.be")) return `https://www.youtube.com/embed/${parsed.pathname.slice(1)}`;
    if (parsed.hostname.includes("youtube.com")) return `https://www.youtube.com/embed/${parsed.searchParams.get("v") || parsed.pathname.split("/").pop()}`;
    if (parsed.hostname.includes("vimeo.com")) return `https://player.vimeo.com/video/${parsed.pathname.split("/").filter(Boolean).pop()}`;
  } catch {}
  return "";
}

async function addTeachingMaterial(form, formData) {
  if (activeRole !== "teacher") return toast("Vetëm mësuesit mund të shtojnë materiale.");
  const file = form.elements.file.files[0];
  const url = String(formData.get("url") || "").trim();
  if (!file && !url) return toast("Shtoni një skedar ose një lidhje.");
  const source = file ? URL.createObjectURL(file) : url;
  state.teachingMaterials.unshift({ id: createLocalId(), title: String(formData.get("title")).trim(), type: String(formData.get("type")), category: String(formData.get("category")).trim(), lesson: String(formData.get("lesson")).trim(), studentId: String(formData.get("studentId") || ""), source, fileName: file?.name || "", temporary: Boolean(file) });
  persistTeachingMaterials();
  navigate("tools");
  toast(file ? "Materiali u shtua për këtë sesion." : "Materiali u ruajt në bibliotekë.");
}

function persistTeachingMaterials() {
  const permanentMaterials = state.teachingMaterials.filter((item) => !item.temporary);
  safeLocalSet("atlas-teaching-materials", JSON.stringify(permanentMaterials));
}

function removeTeachingMaterial(materialId) {
  if (activeRole !== "teacher") return toast("Vetëm mësuesit mund të fshijnë materiale.");
  const material = state.teachingMaterials.find((item) => item.id === materialId);
  if (material?.temporary) URL.revokeObjectURL(material.source);
  state.teachingMaterials = state.teachingMaterials.filter((item) => item.id !== materialId);
  persistTeachingMaterials();
  navigate("tools");
  toast("Materiali u fshi.");
}

function renderAAC() {
  const material = state.lastMaterial || generateAAC("Dua të mësoj larjen e duarve.");
  state.lastMaterial = material;
  return `
    <section class="glass-card">
      <p class="eyebrow">Gjeneratori i materialeve AAC</p>
      <h2>Krijo mbështetje gati për klasë</h2>
      <div class="form-row" style="gap:0.7rem; align-items:end;">
        ${field("Objektivi i mësimit", `<input id="aacPrompt" value="Dua të mësoj larjen e duarve." />`)}
        <button class="primary-button" data-action="generate-aac">Krijo</button>
      </div>
      <div class="toolbar">
        <button class="secondary-button" data-action="print-view">Printo</button>
        <button class="secondary-button" data-action="download-placeholder">Shkarko PDF</button>
        <button class="secondary-button" data-action="copy-material">Kopjo</button>
        <button class="secondary-button" data-action="edit-material">Ndrysho</button>
        <button class="secondary-button" data-action="regenerate-material">Rigjenero</button>
      </div>
    </section>
    <section id="aacOutput" class="materials-grid">${renderMaterial(material)}</section>
  `;
}

function renderMaterial(material) {
  return `
    ${materialCard("Kartela mësimore", material.flashcards.map((card) => `<strong>${card.word}</strong><span>${card.cue}</span>`))}
    <article class="material-card">
      <h3>Tabela e komunikimit</h3>
      <div class="board-grid">${material.communicationBoard.flat().map((cell) => `<div class="board-cell" contenteditable="false">${cell}</div>`).join("")}</div>
    </article>
    ${materialCard("Sekuenca vizuale", material.visualSequence)}
    ${materialCard("Histori sociale", material.socialStory)}
    ${materialCard("Aktivitete në klasë", material.activities)}
    ${materialCard("Fletë pune për printim", material.worksheets)}
    ${materialCard("Tabela e shpërblimit", material.rewardChart.map((item) => `${item.step}: ende pa u fituar`))}
    ${materialCard("Lojë përputhjeje", material.matchingGame.map((item) => `${item.word} me ${item.match}`))}
    ${materialCard("Lista e fjalorit", material.vocabulary)}
    ${materialCard("Nxitje me figura", material.picturePrompts)}
    ${materialCard("Listë kontrolli", material.checklist.map((item) => item.label))}
    ${materialCard("Kohëmatësi dhe rutina", [...material.timerSequence.map((item) => `${item.step}: ${item.minutes} min`), ...material.routineSchedule])}
  `;
}

function materialCard(title, items) {
  return `
    <article class="material-card">
      <h3>${title}</h3>
      <ul class="clean-list">${items.map((item) => `<li><span class="status-dot"></span>${item}</li>`).join("")}</ul>
    </article>
  `;
}

function renderCommunicationBoards() {
  return `
    <section class="communication-module-shell" aria-label="Gjenero materiale">
      <iframe
        class="communication-module-frame"
        title="Gjenero materiale"
        data-module-src="components/tabela-komunikimi/module/final.html?v=20260926-input-privacy-1"
      ></iframe>
    </section>
  `;
}

function renderSchedule() {
  const entries = getStudentSchedule(state.currentStudent.id)[state.scheduleDay] || [];
  const weekDates = scheduleWeekDates();
  const goals = state.currentStudent.immediateObjectives.length
    ? state.currentStudent.immediateObjectives
    : ["Të ndjekë rutinën e ditës", "Të kërkojë ndihmë"];
  return `
    <section class="cute-schedule-shell">
      <svg class="schedule-decoration flower-one" viewBox="0 0 80 80" aria-hidden="true"><path d="M39 42C18 45 11 27 25 22c-1-17 23-19 27-4 16-5 24 17 9 25 8 15-14 25-22 10-10 12-28-3-17-15 4-4 10-3 17 4Z"/><circle cx="40" cy="38" r="9"/></svg>
      <svg class="schedule-decoration leaf-sprig" viewBox="0 0 90 90" aria-hidden="true"><path d="M15 76C32 58 48 40 70 17"/><ellipse cx="30" cy="59" rx="13" ry="7" transform="rotate(38 30 59)"/><ellipse cx="47" cy="43" rx="13" ry="7" transform="rotate(-32 47 43)"/><ellipse cx="62" cy="28" rx="12" ry="7" transform="rotate(35 62 28)"/></svg>
      <div class="schedule-heading">
        <div class="schedule-heading-title">
          <p class="eyebrow">PlanifikoMeAtlas</p>
          <h2>Orari i javës</h2>
        </div>
        <div class="schedule-week-control">
          <button class="schedule-calendar-button" type="button" data-action="open-full-calendar">Shiko Kalendarin</button>
          <label class="schedule-date-picker"><span>Zgjidh datën</span><input type="date" data-schedule-date-picker value="${state.selectedScheduleDate}" /></label>
          ${activeRole === "parent" ? `<span class="schedule-read-only-badge">Vetëm për lexim</span>` : ""}
        </div>
        <div class="schedule-heading-lower">
          <p>${activeRole === "parent" ? "Orari përditësohet automatikisht nga mësuesja." : "Organizoni aktivitetet dhe lidhni objektivat me çdo orë."}</p>
          <div class="schedule-week-buttons">
            <button type="button" data-action="schedule-previous-week">← Java e kaluar</button>
            <button type="button" data-action="schedule-next-week">Java tjetër →</button>
          </div>
        </div>
      </div>

      <nav class="schedule-days" aria-label="Ditët e javës">
        ${scheduleDays.map((day, index) => `<button type="button" data-action="schedule-day" data-day-index="${index}" aria-current="${index === state.scheduleDay ? "date" : "false"}"><span>${day}</span><small>${formatScheduleDayDate(weekDates[index])}</small></button>`).join("")}
      </nav>

      <section class="schedule-student-picker" aria-label="Zgjidh nxënësin për orarin">
        <div>
          <h3>Orari i nxënësit</h3>
          <p>Çdo profil ka orarin e vet.</p>
        </div>
        <div class="schedule-student-options">
          ${visibleStudents().map((student) => `
            <button
              type="button"
              data-action="schedule-student"
              data-student-id="${student.id}"
              aria-pressed="${student.id === state.currentStudent.id}"
            >
              <span class="schedule-student-animal" aria-hidden="true">${animalIcon(student.animal)}</span>
              <span><strong>${escapeHtml(student.name)}</strong><small>${escapeHtml(student.initials)}</small></span>
            </button>
          `).join("")}
        </div>
      </section>

      ${activeRole === "teacher" ? `<section class="schedule-goal-bank">
        <div>
          <h3>Objektivat për t'u lidhur</h3>
          <p>Zvarriteni një objektiv te ora e dëshiruar.</p>
        </div>
        <form class="schedule-goal-add-form" id="scheduleGoalAddForm">
          <input name="goal" maxlength="160" placeholder="Shkruaj një objektiv" aria-label="Objektiv i ri për orarin" />
          <button class="secondary-button" type="submit">Shto objektiv</button>
        </form>
        <div class="schedule-goal-chips">
          ${goals.map((goal, index) => `<button class="schedule-goal-chip" type="button" draggable="true" data-schedule-goal="${escapeHtml(goal)}"><span aria-hidden="true">★</span>${escapeHtml(goal)}</button>`).join("")}
        </div>
      </section>` : ""}

      <section class="schedule-day-panel">
        <div class="schedule-day-title">
          <span class="schedule-animal" aria-hidden="true">${animalIcon(state.currentStudent.animal)}</span>
          <div><p>Plani ditor</p><h3>${scheduleDays[state.scheduleDay]}</h3></div>
        </div>
        <div class="schedule-slots">
          ${entries.length ? entries.map((slot, index) => `
            <article class="schedule-slot schedule-pastel-${(index % 3) + 1}" ${activeRole === "teacher" ? `data-schedule-slot="${slot.id}"` : ""}>
              ${activeRole === "teacher" ? `<button class="schedule-complete" type="button" data-action="toggle-slot-complete" data-slot-id="${slot.id}" aria-pressed="${slot.completed}" aria-label="${slot.completed ? "Shëno si të papërfunduar" : "Shëno si të përfunduar"}: ${escapeHtml(slot.activity)}">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 2.8 2.7 5.5 6.1.9-4.4 4.3 1 6.1-5.4-2.9-5.4 2.9 1-6.1-4.4-4.3 6.1-.9Z"/></svg>
              </button>` : ""}
              <${activeRole === "teacher" ? "button" : "div"} class="schedule-slot-main" ${activeRole === "teacher" ? `type="button" data-action="edit-schedule-slot" data-slot-id="${slot.id}"` : ""}>
                <span class="schedule-time">${slot.start} – ${slot.end}</span>
                <strong>${escapeHtml(slot.activity)}</strong>
                <span class="schedule-linked-goal ${slot.goal ? "has-goal" : ""}">${slot.goal ? `Objektivi: ${escapeHtml(slot.goal)}` : (activeRole === "teacher" ? "Shtoni ose zvarritni një objektiv" : "Pa objektiv të caktuar")}</span>
              </${activeRole === "teacher" ? "button" : "div"}>
              ${activeRole === "teacher" ? `<span class="schedule-edit-hint">Klikoni për ta ndryshuar</span>` : ""}
            </article>
          `).join("") : `<div class="schedule-empty-day"><strong>Nuk ka orar të caktuar për këtë ditë.</strong><span>Zgjidhni një ditë tjetër ose javën e ardhshme.</span></div>`}
        </div>
        <button class="secondary-button schedule-selected-events" type="button" data-action="manage-selected-date">${activeRole === "parent" ? "Shiko ngjarjet e kësaj date" : "Menaxho ngjarjet e kësaj date"}</button>
      </section>
    </section>
  `;
}

function renderYearCalendar() {
  const months = ["Janar", "Shkurt", "Mars", "Prill", "Maj", "Qershor", "Korrik", "Gusht", "Shtator", "Tetor", "Nëntor", "Dhjetor"];
  const weekdays = ["H", "M", "M", "E", "P", "S", "D"];
  const today = new Date();
  const monthCards = months.map((month, monthIndex) => {
    const days = new Date(state.calendarYear, monthIndex + 1, 0).getDate();
    const startOffset = (new Date(state.calendarYear, monthIndex, 1).getDay() + 6) % 7;
    const blanks = Array.from({ length: startOffset }, () => `<span class="calendar-empty" aria-hidden="true"></span>`).join("");
    const dateButtons = Array.from({ length: days }, (_, index) => {
      const day = index + 1;
      const date = `${state.calendarYear}-${String(monthIndex + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      const events = state.calendarEvents.filter((event) => calendarEventDateForYear(event, state.calendarYear) === date);
      const isToday = today.getFullYear() === state.calendarYear && today.getMonth() === monthIndex && today.getDate() === day;
      const isSelected = state.selectedScheduleDate === date;
      return `<button class="calendar-date ${events.length ? "has-events" : ""} ${isToday ? "is-today" : ""} ${isSelected ? "is-selected" : ""}" type="button" data-action="open-calendar-date" data-date="${date}" aria-label="${day} ${month} ${state.calendarYear}${events.length ? `, ${events.length} ngjarje` : ""}"><span>${day}</span>${events.length ? `<small>${events.length}</small>` : ""}</button>`;
    }).join("");
    return `<article class="calendar-month"><h4>${month}</h4><div class="calendar-weekdays">${weekdays.map((day) => `<span>${day}</span>`).join("")}</div><div class="calendar-days">${blanks}${dateButtons}</div></article>`;
  }).join("");

  return `<section class="year-calendar" aria-label="Kalendari vjetor ${state.calendarYear}">
    <div class="year-calendar-header"><div><p class="eyebrow">Datat e rëndësishme</p><h3>Kalendari ${state.calendarYear}</h3><p>Klikoni një datë për të hapur orarin e asaj dite.</p></div><div class="year-calendar-actions"><button type="button" data-action="calendar-previous-year" aria-label="Viti i kaluar">←</button><button type="button" data-action="calendar-today">Sot</button><button type="button" data-action="calendar-next-year" aria-label="Viti tjetër">→</button></div></div>
    <div class="calendar-month-grid">${monthCards}</div>
  </section>`;
}

function changeCalendarYear(offset) {
  state.calendarYear += offset;
  openCalendarModal();
}

function openCalendarModal() {
  openModal("Planifikimi vjetor", `Kalendari ${state.calendarYear}`, renderYearCalendar());
}

function calendarTypeLabel(type) {
  return ({ EXAM: "Provimi", HOLIDAY: "Pushim", TRIP: "Ekskursion", DEADLINE: "Afat", BIRTHDAY: "Ditëlindje", OTHER: "Tjetër" })[type] || "Tjetër";
}

function openCalendarDate(date, editEventId = "") {
  const events = state.calendarEvents.filter((event) => calendarEventDateForYear(event, state.calendarYear) === date).sort((a, b) => (a.time || "").localeCompare(b.time || ""));
  const edited = events.find((event) => event.id === editEventId) || null;
  const parsedDate = new Date(`${date}T00:00:00`);
  const albanianDays = ["E diel", "E hënë", "E martë", "E mërkurë", "E enjte", "E premte", "E shtunë"];
  const albanianMonths = ["janar", "shkurt", "mars", "prill", "maj", "qershor", "korrik", "gusht", "shtator", "tetor", "nëntor", "dhjetor"];
  const displayDate = `${albanianDays[parsedDate.getDay()]}, ${parsedDate.getDate()} ${albanianMonths[parsedDate.getMonth()]} ${parsedDate.getFullYear()}`;
  openModal("Planifikimi i datës", displayDate, `
    <button class="secondary-button calendar-view-schedule" type="button" data-action="view-schedule-date" data-date="${date}">Shiko orarin e kësaj dite</button>
    <section class="calendar-event-list">
      ${events.length ? events.map((event) => `<article><span class="calendar-event-type">${calendarTypeLabel(event.type)}</span><div><strong>${escapeHtml(event.title)}</strong><small>${event.time ? `${event.time} · ` : ""}${escapeHtml(event.notes || "Pa shënime")}</small></div><div class="calendar-event-actions">${activeRole !== "teacher" || event.recurrence === "ANNUAL" ? `<span class="calendar-automatic-badge">${activeRole === "parent" ? "Vetëm lexim" : "Automatike"}</span>` : `<button type="button" data-action="edit-calendar-event" data-event-id="${event.id}" data-date="${date}">Ndrysho</button><button type="button" class="danger-button" data-action="delete-calendar-event" data-event-id="${event.id}">Fshi</button>`}</div></article>`).join("") : `<p class="calendar-no-events">Nuk ka ngjarje për këtë datë.</p>`}
    </section>
    ${activeRole === "teacher" ? `<form id="calendarEventForm" class="calendar-event-form">
      <input type="hidden" name="id" value="${edited?.id || ""}" />
      <input type="hidden" name="date" value="${date}" />
      <h3>${edited ? "Ndrysho ngjarjen" : "Shto ngjarje"}</h3>
      ${field("Titulli", `<input name="title" maxlength="120" value="${escapeHtml(edited?.title || "")}" placeholder="P.sh. Ekskursion në muze" required />`)}
      ${field("Nxënësi", `<select name="studentId" required>${visibleStudents().map((student) => `<option value="${student.id}" ${(edited?.studentId || state.currentStudent?.id) === student.id ? "selected" : ""}>${escapeHtml(student.name)}</option>`).join("")}</select>`)}
      <div class="calendar-event-form-row">${field("Lloji", `<select name="type">${[["EXAM", "Provimi"], ["HOLIDAY", "Pushim"], ["TRIP", "Ekskursion"], ["DEADLINE", "Afat"], ["OTHER", "Tjetër"]].map(([value, label]) => `<option value="${value}" ${edited?.type === value ? "selected" : ""}>${label}</option>`).join("")}</select>`)}${field("Ora (opsionale)", `<input name="time" type="time" value="${edited?.time || ""}" />`)}</div>
      ${field("Shënime (opsionale)", `<textarea name="notes" rows="3" maxlength="1000">${escapeHtml(edited?.notes || "")}</textarea>`)}
      <button class="primary-button" type="button" data-action="save-calendar-event">${edited ? "Ruaj ndryshimet" : "Shto në kalendar"}</button>
    </form>` : ""}`);
}

function calendarTeacherId() {
  if (activeRole === "teacher") return activeUser?.id || "";
  if (activeRole === "parent") return visibleStudents()[0]?.teacherId || state.currentStudent?.teacherId || "";
  return "";
}

async function loadCalendarEvents() {
  const teacherId = calendarTeacherId();
  if (!teacherId) {
    state.calendarEvents = [];
    return;
  }
  try {
    const response = await atlasFetch(atlasApi(`/api/calendar-events?teacherId=${encodeURIComponent(teacherId)}`));
    if (!response.ok) throw new Error("Calendar unavailable");
    state.calendarEvents = filterCalendarEventsForRole((await response.json()).events || []);
  } catch {
    state.calendarEvents = filterCalendarEventsForRole(safeLocalJson(`atlas-calendar-${teacherId}`, []));
  }
}

function filterCalendarEventsForRole(events) {
  if (activeRole !== "parent") return events;
  const allowedStudentIds = new Set(visibleStudents().map((student) => String(student.id)));
  return events.filter((event) => {
    if (event.studentId) return allowedStudentIds.has(String(event.studentId));
    if (event.sourceKey?.startsWith("birthday:")) return allowedStudentIds.has(event.sourceKey.slice("birthday:".length));
    return false;
  });
}

function removeChildCalendarDataLocally(studentId) {
  state.calendarEvents = state.calendarEvents.filter((event) => (
    String(event.studentId || "") !== studentId
    && String(event.sourceKey || "") !== `birthday:${studentId}`
  ));
  try {
    const calendarKeys = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key?.startsWith("atlas-calendar-")) calendarKeys.push(key);
    }
    calendarKeys.forEach((key) => {
      const events = safeLocalJson(key, []);
      if (!Array.isArray(events)) return;
      const filtered = events.filter((event) => (
        String(event.studentId || "") !== studentId
        && String(event.sourceKey || "") !== `birthday:${studentId}`
      ));
      safeLocalSet(key, JSON.stringify(filtered));
    });
  } catch { /* Injoro dështimet lokale gjatë pastrimit të kalendarit. */ }
}

function calendarEventDateForYear(event, year) {
  return event.recurrence === "ANNUAL" && event.monthDay ? `${year}-${event.monthDay}` : event.date;
}

async function syncStudentBirthdayEvent(student) {
  try {
    await atlasFetch(atlasApi("/api/calendar-events/sync-birthday"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ studentId: student.id, teacherId: student.teacherId, studentName: student.name, birthday: student.birthday })
    });
  } catch (error) {
    console.error("Birthday sync failed.", error);
  }
}

async function saveCalendarEvent(formData) {
  if (activeRole !== "teacher" || !activeUser?.id) return toast("Vetëm mësuesja mund të planifikojë ngjarje.");
  const event = Object.fromEntries(formData.entries());
  event.teacherId = activeUser.id;
  try {
    const response = await atlasFetch(atlasApi("/api/calendar-events"), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(event) });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || "Ngjarja nuk u ruajt.");
    const index = state.calendarEvents.findIndex((item) => item.id === payload.event.id);
    if (index >= 0) state.calendarEvents[index] = payload.event;
    else state.calendarEvents.push(payload.event);
    safeLocalSet(`atlas-calendar-${activeUser.id}`, JSON.stringify(state.calendarEvents));
    closeModal();
    navigate("schedules");
    toast("Ngjarja u ruajt në kalendar.");
  } catch (error) {
    toast(error.message || "Ngjarja nuk u ruajt.");
  }
}

async function deleteCalendarEvent(eventId) {
  if (activeRole !== "teacher" || !activeUser?.id) return;
  try {
    const response = await atlasFetch(atlasApi(`/api/calendar-events/${encodeURIComponent(eventId)}?teacherId=${encodeURIComponent(activeUser.id)}`), { method: "DELETE" });
    if (!response.ok) throw new Error("Ngjarja nuk u fshi.");
    state.calendarEvents = state.calendarEvents.filter((event) => event.id !== eventId);
    safeLocalSet(`atlas-calendar-${activeUser.id}`, JSON.stringify(state.calendarEvents));
    closeModal();
    navigate("schedules");
    toast("Ngjarja u fshi.");
  } catch (error) {
    toast(error.message || "Ngjarja nuk u fshi.");
  }
}

function selectScheduleDay(index) {
  if (!Number.isInteger(index) || index < 0 || index >= scheduleDays.length) return;
  state.scheduleDay = index;
  state.selectedScheduleDate = scheduleWeekDates()[index];
  navigate("schedules");
}

function mondayForDate(value) {
  const date = new Date(`${value}T12:00:00`);
  const day = (date.getDay() + 6) % 7;
  date.setDate(date.getDate() - day);
  return date;
}

function scheduleWeekDates() {
  const monday = mondayForDate(state.selectedScheduleDate);
  return scheduleDays.map((_, index) => {
    const date = new Date(monday);
    date.setDate(monday.getDate() + index);
    return date.toISOString().slice(0, 10);
  });
}

function formatScheduleDayDate(value) {
  const date = new Date(`${value}T12:00:00`);
  return `${String(date.getDate()).padStart(2, "0")}/${String(date.getMonth() + 1).padStart(2, "0")}`;
}

function selectScheduleDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return;
  const date = new Date(`${value}T12:00:00`);
  state.selectedScheduleDate = value;
  state.scheduleDay = (date.getDay() + 6) % 7;
  state.calendarYear = date.getFullYear();
  closeModal();
  navigate("schedules");
}

function getStudentSchedule(studentId) {
  if (!state.scheduleByStudent[studentId]) state.scheduleByStudent[studentId] = createInitialSchedule();
  return state.scheduleByStudent[studentId];
}

function persistSchedules() {
  safeLocalSet("atlas-schedules", JSON.stringify(state.scheduleByStudent));
  void persistServerState({ scheduleByStudent: state.scheduleByStudent });
}

function selectScheduleStudent(studentId) {
  const student = state.students.find((item) => item.id === studentId);
  if (!student) return;
  activateStudent(student);
  getStudentSchedule(student.id);
  navigate("schedules");
  toast(`U hap orari i ${student.name}.`);
}

function nextScheduleWeek() {
  changeScheduleWeek(1);
}

function previousScheduleWeek() {
  changeScheduleWeek(-1);
}

function changeScheduleWeek(offset) {
  const date = new Date(`${state.selectedScheduleDate}T12:00:00`);
  date.setDate(date.getDate() + offset * 7);
  state.selectedScheduleDate = date.toISOString().slice(0, 10);
  state.scheduleWeekOffset += offset;
  navigate("schedules");
}

function findScheduleSlot(slotId) {
  return getStudentSchedule(state.currentStudent.id).flat().find((slot) => slot.id === slotId);
}

function toggleScheduleSlot(slotId) {
  if (activeRole !== "teacher") return;
  const slot = findScheduleSlot(slotId);
  if (!slot) return;
  slot.completed = !slot.completed;
  persistSchedules();
  navigate("schedules");
  toast(slot.completed ? "Objektivi i orës u përfundua!" : "Objektivi u rihap.");
}

function openScheduleSlotEditor(slotId) {
  if (activeRole !== "teacher") return;
  const slot = findScheduleSlot(slotId);
  if (!slot) return;
  openModal("Ndryshim i shpejtë", "Ndrysho orën", `
    <form id="scheduleSlotForm" class="schedule-slot-form">
      <input type="hidden" name="slotId" value="${slot.id}" />
      <div class="schedule-time-fields">
        ${field("Fillimi", `<input type="time" name="start" value="${slot.start}" required />`)}
        ${field("Përfundimi", `<input type="time" name="end" value="${slot.end}" required />`)}
      </div>
      ${field("Lënda ose aktiviteti", `<input name="activity" value="${escapeHtml(slot.activity)}" required />`)}
      ${field("Objektivi", `<input name="goal" value="${escapeHtml(slot.goal || "")}" placeholder="Shkruaj objektivin e kësaj ore" />`)}
      <button class="primary-button" type="submit">Ruaj ndryshimet</button>
    </form>
  `);
}

function saveScheduleSlot(formData) {
  if (activeRole !== "teacher") return;
  const slot = findScheduleSlot(String(formData.get("slotId")));
  if (!slot) return;
  slot.start = String(formData.get("start"));
  slot.end = String(formData.get("end"));
  slot.activity = String(formData.get("activity")).trim();
  slot.goal = String(formData.get("goal") || "");
  persistSchedules();
  closeModal();
  navigate("schedules");
  toast("Ora u përditësua.");
}

function addScheduleGoal(formData, form) {
  if (activeRole !== "teacher" || !state.currentStudent) return;
  const goal = String(formData.get("goal") || "").trim();
  if (!goal) return toast("Shkruani objektivin që dëshironi të shtoni.");
  if (state.currentStudent.immediateObjectives.includes(goal)) {
    form?.reset?.();
    return toast("Ky objektiv ekziston tashmë.");
  }
  state.currentStudent.immediateObjectives.push(goal);
  saveStudents();
  refreshDerivedState();
  navigate("schedules");
  form?.reset?.();
  toast("Objektivi u shtua dhe mund të zvarritet te ora e dëshiruar.");
}

function handleScheduleDragStart(event) {
  if (activeRole !== "teacher") return;
  const chip = event.target.closest("[data-schedule-goal]");
  if (!chip || !event.dataTransfer) return;
  event.dataTransfer.setData("text/plain", chip.dataset.scheduleGoal);
  event.dataTransfer.effectAllowed = "copy";
}

function handleScheduleDragOver(event) {
  if (activeRole !== "teacher") return;
  const slot = event.target.closest("[data-schedule-slot]");
  if (!slot) return;
  event.preventDefault();
  slot.classList.add("drag-over");
}

function handleScheduleDragLeave(event) {
  if (activeRole !== "teacher") return;
  const slot = event.target.closest("[data-schedule-slot]");
  if (slot && !slot.contains(event.relatedTarget)) slot.classList.remove("drag-over");
}

function handleScheduleDrop(event) {
  if (activeRole !== "teacher") return;
  const slotNode = event.target.closest("[data-schedule-slot]");
  if (!slotNode || !event.dataTransfer) return;
  event.preventDefault();
  const slot = findScheduleSlot(slotNode.dataset.scheduleSlot);
  const goal = event.dataTransfer.getData("text/plain");
  if (!slot || !goal) return;
  slot.goal = goal;
  persistSchedules();
  navigate("schedules");
  toast("Objektivi u lidh me orën.");
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function renderProgress() {
  const students = visibleStudents();
  const historyEntries = getProgressHistoryEntries(students);
  return `
    <section class="student-preview-grid progress-student-picker">${students.map((student) => `<button class="student-preview-card" type="button" data-action="select-progress-student" data-student-id="${student.id}"><span class="animal-avatar">${animalIcon(student.animal)}</span><span class="student-preview-name">${escapeHtml(student.name)}</span><span class="student-preview-initials">${student.id === state.currentStudent.id ? "I zgjedhur" : "Zgjidh"}</span></button>`).join("")}</section>
    <section class="progress-results-layout">
      <form class="glass-card progress-result-form" id="progressForm">
        <p class="eyebrow">Rezultat i ri</p>
        <h2>Ndiq progresin</h2>
        <p>Po regjistroni rezultat për <strong>${escapeHtml(state.currentStudent.name)}</strong>.</p>
        ${field("Data", `<input name="date" type="date" value="${new Date().toISOString().slice(0, 10)}" />`)}
        ${field("Objektivi", `<input name="goal" value="${state.currentStudent.immediateObjectives[0]}" />`)}
        ${field("Rezultati i arritur", `<textarea name="result" placeholder="P.sh. Kërkoi ndihmë pa kujtesë dhe përfundoi detyrën." required></textarea>`)}
        <button class="primary-button" type="submit">Ruaj rezultatin</button>
      </form>
      <section class="glass-card recorded-results">
        <div class="card-header progress-history-header"><div><p class="eyebrow">Historia</p><h2>Rezultatet e arritura</h2></div><span class="badge">${historyEntries.length} shënime</span></div>
        ${field("Filtro sipas nxënësit", `<select id="progressHistoryFilter"><option value="all" ${state.progressHistoryStudentId === "all" ? "selected" : ""}>Të gjithë nxënësit</option>${students.map((student) => `<option value="${student.id}" ${state.progressHistoryStudentId === student.id ? "selected" : ""}>${escapeHtml(student.name)}</option>`).join("")}</select>`)}
        <ul class="result-list">
          ${historyEntries.length ? historyEntries.map(({ entry, student }) => `<li><div class="result-entry-meta"><time>${escapeHtml(entry.date)}</time><span class="result-student-name">${escapeHtml(student.name)}</span></div><div><strong>${escapeHtml(entry.goal)}</strong><p>${escapeHtml(entry.result)}</p></div></li>`).join("") : `<li class="empty-result-history">Nuk ka rezultate të regjistruara për këtë filtër.</li>`}
        </ul>
      </section>
    </section>
  `;
}

function getProgressHistoryEntries(students = visibleStudents()) {
  const allowedStudents = state.progressHistoryStudentId === "all"
    ? students
    : students.filter((student) => student.id === state.progressHistoryStudentId);
  return allowedStudents
    .flatMap((student) => getStudentProgress(student.id).map((entry) => ({ entry, student })))
    .sort((a, b) => String(b.entry.date || "").localeCompare(String(a.entry.date || "")));
}

function renderParentProgress() {
  const students = visibleStudents();
  return `<section class="student-preview-grid">${students.map((student) => `<article class="glass-card"><span class="animal-avatar">${animalIcon(student.animal)}</span><h2>${student.nickname}</h2><h3>Progresi i fëmijës</h3><ul class="result-list">${getStudentProgress(student.id).slice().reverse().map((entry) => `<li><time>${escapeHtml(entry.date)}</time><div><strong>${escapeHtml(entry.goal)}</strong><p>${escapeHtml(entry.result)}</p></div></li>`).join("") || "<li>Ende nuk ka shënime progresi.</li>"}</ul></article>`).join("") || `<div class="glass-card">Administratori nuk ka lidhur ende një fëmijë me këtë llogari.</div>`}</section>`;
}

function renderParentReports() {
  if (state.reportPreviewOpen) return renderReports();
  return `<section class="student-list-heading"><div><p class="eyebrow">Raporte private</p><h2>Raportet e fëmijës</h2></div></section><section class="report-student-grid">${visibleStudents().map((student) => {
    const progress = getStudentProgress(student.id).slice().reverse();
    const latest = progress[0];
    return `<article class="glass-card"><span class="animal-avatar">${animalIcon(student.animal)}</span><h2>${student.nickname}</h2>${latest ? `<div class="admin-email-note"><small>${escapeHtml(latest.date)}</small><p>${escapeHtml(latest.goal)}: ${escapeHtml(latest.result)}</p></div>` : `<p>Ende nuk ka rezultate të regjistruara.</p>`}<button class="secondary-button" type="button" data-action="open-report-preview" data-student-id="${student.id}">Hap raportin e progresit</button></article>`;
  }).join("")}</section>`;
}

function renderReports() {
  if (!state.reportPreviewOpen) return renderReportList();

  const report = getParentReport(state.currentStudent);
  const canEdit = activeRole === "teacher";
  return `
    <button class="student-back-button" type="button" data-action="back-report-list">← Kthehu te raportet</button>
    <section class="report-preview-toolbar">
      <div><p class="eyebrow">Preview</p><h2>Raporti i ${state.currentStudent.nickname}</h2></div>
      <div class="report-actions">
        ${canEdit ? `<button class="secondary-button" type="button" data-action="edit-parent-report">Ndrysho raportin</button>` : ""}
        <button class="primary-button" type="button" data-action="download-report-pdf">Shkarko PDF</button>
        <button class="secondary-button" type="button" data-action="print-parent-report">Printo</button>
      </div>
    </section>
    <article class="report-paper" id="parentReport">
      <header class="report-paper-header">
        <span class="animal-avatar" aria-hidden="true">${animalIcon(state.currentStudent.animal)}</span>
        <div><p>PlanifikoMeAtlas</p><h2>${report.title}</h2><span>${state.currentStudent.initials} · ${new Date().toLocaleDateString("sq-AL")}</span></div>
      </header>
      <p class="report-intro">Përmbledhje e qartë e progresit, e përgatitur për familjen.</p>
      <section class="report-paper-grid">
        ${profileCard("Pikat e forta", report.strengths)}
        ${profileCard("Rezultatet e arritura", report.achievements.map(escapeHtml))}
        ${profileCard("Fusha që duan mbështetje", report.support)}
        ${profileCard("Aktivitete të sugjeruara në shtëpi", report.homeActivities)}
      </section>
    </article>
    ${canEdit ? renderParentReportEditor(report) : ""}
  `;
}

function reportLines(value) {
  return escapeHtml((Array.isArray(value) ? value : []).join("\n"));
}

function getParentReport(student) {
  const generated = generateParentReport(student, getStudentProgress(student.id));
  const plan = state.planAnalysesByStudent[student.id]?.summary;
  if (plan) {
    if (plan.strengths?.length) generated.strengths = plan.strengths;
    if (plan.challenges?.length) generated.support = plan.challenges;
  }
  return { ...generated, ...(state.reportsByStudent[student.id] || {}) };
}

function renderParentReportEditor(report) {
  return `<form class="glass-card report-edit-form" id="parentReportEditForm" hidden>
    <div class="card-header"><div><p class="eyebrow">Modifikimi nga mësuesja</p><h2>Ndrysho raportin</h2><p>Shkruani një pikë për çdo rresht. Ndryshimet ruhen për këtë nxënës.</p></div></div>
    ${field("Titulli", `<input name="title" maxlength="160" value="${escapeHtml(report.title)}" required />`)}
    ${field("Pikat e forta", `<textarea name="strengths" rows="4">${reportLines(report.strengths)}</textarea>`)}
    ${field("Rezultatet e arritura", `<textarea name="achievements" rows="6">${reportLines(report.achievements)}</textarea>`)}
    ${field("Fushat që duan mbështetje", `<textarea name="support" rows="4">${reportLines(report.support)}</textarea>`)}
    ${field("Aktivitete të sugjeruara në shtëpi", `<textarea name="homeActivities" rows="4">${reportLines(report.homeActivities)}</textarea>`)}
    <div class="toolbar"><button class="primary-button" type="submit">Ruaj ndryshimet</button><button class="secondary-button" type="button" data-action="cancel-report-edit">Anulo</button></div>
  </form>`;
}

function saveParentReport(formData) {
  if (activeRole !== "teacher") return toast("Vetëm mësuesja mund ta ndryshojë raportin.");
  const studentId = state.currentStudent?.id;
  if (!studentId) return;
  state.reportsByStudent[studentId] = {
    title: String(formData.get("title") || "").trim(),
    strengths: linesFrom(formData, "strengths"),
    achievements: linesFrom(formData, "achievements"),
    support: linesFrom(formData, "support"),
    homeActivities: linesFrom(formData, "homeActivities"),
    updatedAt: new Date().toISOString(),
    updatedBy: activeUser?.id || "teacher"
  };
  persistReports();
  navigate("reports", { keepReportPreview: true });
  toast("Ndryshimet në raport u ruajtën.");
}

function renderReportList() {
  return `
    <section class="student-list-heading report-list-heading">
      <div><p class="eyebrow">Raporte për prindër</p><h2>Zgjidhni nxënësin</h2><p>Çdo profil ka preview-n dhe raportin e vet.</p></div>
      <span class="privacy-badge">Raporte private</span>
    </section>
    <section class="report-student-grid" aria-label="Lista e raporteve të nxënësve">
      ${visibleStudents().map((student) => {
        const results = getStudentProgress(student.id);
        return `<button class="report-student-card" type="button" data-action="open-report-preview" data-student-id="${student.id}" aria-label="Hap raportin e ${student.nickname}, ${student.initials}">
          <span class="animal-avatar" aria-hidden="true">${animalIcon(student.animal)}</span>
          <span><strong>${escapeHtml(student.name)}</strong><small>${escapeHtml(student.initials)}</small></span>
          <span class="report-ready-badge">Raporti gati</span>
          <span class="report-result-count">${results.length} rezultate të regjistruara</span>
        </button>`;
      }).join("")}
    </section>
  `;
}

function renderCoach() {
  return `
    <section class="chat-shell">
      <div class="chat-log" id="chatLog">
        ${state.chatMessages.map(renderMessage).join("")}
      </div>
      <form class="chat-form" id="chatForm">
        <label class="field">
          <span>Dërgo mesazh te Atlas</span>
          <input id="chatInput" placeholder="Pyet për strategji, ide mësimi ose shpjegim për familjen..." autocomplete="off" />
        </label>
        <button class="primary-button" type="submit">Dërgo</button>
      </form>
    </section>
  `;
}

function renderSettings() {
  return `
    <section class="settings-grid">
      <article class="settings-panel">
        <h2>Të dhënat e llogarisë</h2>
        <form id="accountIdentityForm">
          ${field("Username", `<input name="username" autocomplete="username" maxlength="254" required value="${escapeHtml(activeUser?.username || "")}" />`)}
          ${field("Email", `<input name="email" type="email" autocomplete="email" maxlength="254" value="${escapeHtml(activeUser?.email || "")}" />`)}
          ${field("Fjalëkalimi aktual", '<input name="currentPassword" type="password" autocomplete="current-password" required />')}
          <button type="submit" class="primary-button">Ruaj të dhënat</button>
        </form>
      </article>
      <article class="settings-panel">
        <h2>Ndrysho fjalëkalimin</h2>
        <form id="accountPasswordForm">
          <input name="username" autocomplete="username" value="${escapeHtml(activeUser?.username || "")}" hidden />
          ${field("Fjalëkalimi aktual", '<input name="currentPassword" type="password" autocomplete="current-password" required />')}
          ${field("Fjalëkalimi i ri", '<input name="newPassword" type="password" autocomplete="new-password" minlength="8" required />')}
          ${field("Konfirmo fjalëkalimin e ri", '<input name="confirmPassword" type="password" autocomplete="new-password" minlength="8" required />')}
          <button type="submit" class="primary-button">Ruaj fjalëkalimin</button>
        </form>
      </article>
      <article class="settings-panel">
        <p class="eyebrow">Pamja</p>
        <h2>Cilësimet</h2>
        <label class="toggle"><span>Modaliteti i errët</span><input type="checkbox" ${state.theme === "dark" ? "checked" : ""} data-action="toggle-theme" /></label>
        ${field("Gjuha", select("language", ["Shqip", "Anglisht", "Spanjisht", "Frëngjisht"]))}
        ${field("Ngjyra e temës", `<input type="color" id="themeColor" value="#3454d1" />`)}
        ${field("Madhësia e shkronjave", `<input id="fontSize" type="range" min="0.9" max="1.2" step="0.05" value="1" />`)}
      </article>
      <article class="settings-panel">
        <p class="eyebrow">Privatësia dhe qasshmëria</p>
        <h2>Kontrollet</h2>
        <label class="toggle"><span>Njoftimet</span><input type="checkbox" checked /></label>
        <label class="toggle"><span>Tregues fokusi me kontrast të lartë</span><input type="checkbox" checked /></label>
        <label class="toggle"><span>Përditësime për lexues ekrani</span><input type="checkbox" checked /></label>
        <div class="toolbar">
          <button class="secondary-button" data-action="backup-placeholder">Rezervim provë</button>
          <button class="danger-button" data-action="clear-memory">Pastro memorien</button>
        </div>
      </article>
    </section>
  `;
}

function attachUploadZone() {
  const zone = document.getElementById("uploadZone");
  if (!zone) return;
  ["dragenter", "dragover"].forEach((name) => zone.addEventListener(name, (event) => {
    event.preventDefault();
    zone.classList.add("drag-over");
  }));
  ["dragleave", "drop"].forEach((name) => zone.addEventListener(name, (event) => {
    event.preventDefault();
    zone.classList.remove("drag-over");
  }));
  zone.addEventListener("drop", (event) => {
    const file = event.dataTransfer.files[0];
    if (file) readPlanFile(file);
  });
}

async function readPlanFile(file) {
  const supported = /\.(pdf|docx|txt|md|csv)$/i.test(file.name);
  if (!supported) return toast("Përdorni një skedar PDF, DOCX, TXT, MD ose CSV.");
  if (file.size > 12 * 1024 * 1024) return toast("Skedari duhet të jetë më i vogël se 12 MB.");
  const selectedFile = document.getElementById("selectedPlanFile");
  if (selectedFile) selectedFile.textContent = `Duke lexuar: ${file.name}`;

  try {
    let binary = "";
    const bytes = new Uint8Array(await file.arrayBuffer());
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    const response = await atlasFetch(atlasApi("/api/extract-plan-text"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName: file.name, data: btoa(binary) })
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || "Skedari nuk mund të lexohej.");
    state.uploadedPlanText = sanitizePlanText(payload.text);
    state.uploadedPlanFileName = file.name;
    if (selectedFile) selectedFile.textContent = `U zgjodh: ${file.name}`;
    toast("Dokumenti u lexua dhe u anonimizua.");
  } catch (error) {
    state.uploadedPlanText = "";
    state.uploadedPlanFileName = "";
    if (selectedFile) selectedFile.textContent = "Skedari nuk mund të lexohej";
    toast(error.message || "Skedari nuk mund të lexohej.");
  }
}

async function generatePlan() {
  const output = document.getElementById("parserOutput");
  const userInputValue = sanitizePlanText(state.uploadedPlanText);

  if (!userInputValue) {
    output.innerHTML = `<section class="glass-card parser-error"><h3>Skedari mungon</h3><p>Zgjidhni një skedar PDF, DOCX, TXT, MD ose CSV para analizimit.</p></section>`;
    toast("Zgjidhni skedarin e planit para analizimit.");
    return;
  }

  output.innerHTML = document.getElementById("loadingTemplate").innerHTML;

  const locallyParsed = normalizeParsedStudent(await parseIEP(userInputValue, ""));
  let summary = buildPlanSummary(locallyParsed);
  let analysisSource = "lokal";
  try {
    const response = await atlasFetch(atlasApi("/api/generate-plan"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [
          { role: "system", content: "Analizo planin në shqip. Kthe VETËM JSON të vlefshëm me çelësat strengths, challenges, objectives; secili duhet të jetë listë me 2-5 fjali të shkurtra, konkrete dhe të bazuara vetëm në dokument. Mos përfshi emra, iniciale, diagnoza ose terma mjekësorë." },
          { role: "user", content: userInputValue }
        ],
        response_format: { type: "json_object" }
      })
    });

    if (!response.ok) throw new Error(`Kërkesa dështoi me statusin ${response.status}`);

    const data = await response.json();
    const candidate = (data.data && typeof data.data === "object")
      ? data.data
      : typeof data.plan === "string"
        ? JSON.parse(data.plan)
        : data.plan;
    summary = normalizePlanSummary(candidate, summary);
    analysisSource = "AI";
  } catch (error) {
    console.warn("Analiza AI nuk ishte e disponueshme; u përdor analizuesi lokal.", error);
    if (window.AtlasFallbackData?.planSummary) {
      summary = normalizePlanSummary(window.AtlasFallbackData.planSummary, summary);
    }
  }

  state.pendingPlanAnalysis = {
    fileName: state.uploadedPlanFileName,
    sanitizedText: userInputValue,
    summary,
    source: analysisSource,
    analyzedAt: new Date().toISOString()
  };
  output.innerHTML = `
    <section class="glass-card plan-summary">
      <p class="eyebrow">Përmbledhja e planit</p>
      <h3>Përmbledhje e strukturuar</h3>
      <div class="plan-summary-grid">
        ${summaryCard("Pikat e forta", summary.strengths)}
        ${summaryCard("Sfidat kryesore", summary.challenges)}
        ${summaryCard("Objektivat e sugjeruara", summary.objectives)}
      </div>
      <p class="plan-save-status" id="planSaveStatus">${planSummaryLifetime}</p>
      <button class="text-button" id="planSaveOptionsButton" type="button" data-action="show-plan-save-options">Lidhe me një nxënës</button>
    </section>
  `;
  openPlanSaveConfirmation();
  toast("Përmbledhja u krijua.");
}

const planSummaryLifetime = "Përmbledhja është e përkohshme dhe humbet kur mbyllni ose rifreskoni faqen.";

function openPlanSaveConfirmation() {
  openModal("Përmbledhja e PIA-s", "A dëshironi ta lidhni me një nxënës?", `
    <p class="modal-choice-copy">${planSummaryLifetime}</p>
    <div class="toolbar modal-choice-actions">
      <button class="primary-button" type="button" data-action="confirm-plan-save">Po</button>
      <button class="secondary-button" type="button" data-action="skip-plan-save">Jo</button>
    </div>
  `);
}

function openPlanStudentPicker() {
  if (!state.pendingPlanAnalysis) {
    closeModal();
    return toast("Nuk ka përmbledhje për t’u lidhur.");
  }
  const students = visibleStudents();
  openModal("Zgjidhni profilin", "Me cilin nxënës dëshironi ta lidhni?", students.length ? `
    <div class="plan-student-picker" role="list">
      ${students.map((student) => `<button class="student-preview-card plan-student-choice" type="button" data-action="assign-plan-student" data-student-id="${student.id}"><span class="animal-avatar" aria-hidden="true">${animalIcon(student.animal)}</span><span class="student-preview-name">${escapeHtml(student.name)}</span></button>`).join("")}
    </div>
    <button class="text-button" type="button" data-action="skip-plan-save">Mos e lidh</button>
  ` : `<p>Nuk ka nxënës të disponueshëm për këtë llogari.</p><button class="secondary-button" type="button" data-action="skip-plan-save">Mbyll</button>`);
}

function skipPlanSave() {
  state.pendingPlanAnalysis = null;
  closeModal();
  const status = document.getElementById("planSaveStatus");
  if (status) status.textContent = planSummaryLifetime;
  document.getElementById("planSaveOptionsButton")?.remove();
  toast("Përmbledhja nuk u lidh me asnjë nxënës.");
}

function assignPlanToStudent(studentId) {
  const analysis = state.pendingPlanAnalysis;
  const student = visibleStudents().find((item) => item.id === studentId);
  if (!analysis || !student) return toast("Zgjidhni një nxënës të vlefshëm.");
  state.planAnalysesByStudent[student.id] = { ...analysis, studentId: student.id };
  persistPlanAnalyses();
  state.pendingPlanAnalysis = null;
  closeModal();
  const status = document.getElementById("planSaveStatus");
  if (status) status.textContent = `U lidh me ${student.name} · Analizë ${analysis.source === "AI" ? "me AI" : "lokale"}. ${planSummaryLifetime}`;
  document.getElementById("planSaveOptionsButton")?.remove();
  toast(`Përmbledhja e PIA-s u lidh përkohësisht me ${student.name}.`);
}

function normalizePlanSummary(value, fallback) {
  const cleanList = (items, defaultItems) => {
    if (!Array.isArray(items)) return defaultItems;
    const cleaned = items.map((item) => sanitizePlanText(String(item))).filter(Boolean).slice(0, 5);
    return cleaned.length ? cleaned : defaultItems;
  };
  return {
    strengths: cleanList(value?.strengths, fallback.strengths),
    challenges: cleanList(value?.challenges, fallback.challenges),
    objectives: cleanList(value?.objectives, fallback.objectives)
  };
}

function buildPlanSummary(student) {
  return {
    strengths: student.strengths.slice(0, 3),
    challenges: student.challenges.slice(0, 3),
    objectives: [...student.immediateObjectives, ...student.longTermObjectives].slice(0, 4)
  };
}

function summaryCard(title, items) {
  const safeItems = items.length ? items : ["Për t'u plotësuar nga mësuesja"];
  return `<article class="plan-summary-card"><h4>${escapeHtml(title)}</h4><ul>${safeItems.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul></article>`;
}

function privatizeStudent(student) {
  const animals = ["bear", "lion", "rabbit", "fox"];
  const index = state.students.length;
  student.nickname = `Ylli i Ri ${index + 1}`;
  student.name = student.nickname;
  student.initials = "N.X.";
  student.birthday = "Nuk është shënuar";
  student.animal = animals[index % animals.length];
  student.learningStyle = student.communication || "Përfiton nga udhëzimet e qarta dhe mbështetja vizuale.";
  student.diagnosis = "Profil mësimor";
  return student;
}

function filterMaterialLibraryFromControls() {
  const query = (document.getElementById("materialLibrarySearch")?.value || "").trim().toLowerCase();
  const type = document.getElementById("materialLibraryType")?.value || "All";
  const category = document.getElementById("materialLibraryCategory")?.value || "All";
  const materials = state.teachingMaterials.filter((material) => {
    const searchable = `${material.title} ${material.lesson} ${material.category} ${material.fileName || ""}`.toLowerCase();
    return (!query || searchable.includes(query)) && (type === "All" || material.type === type) && (category === "All" || material.category === category);
  });
  const grid = document.getElementById("materialLibraryGrid");
  if (grid) grid.innerHTML = materials.length ? materials.map(renderTeachingMaterialCard).join("") : `<div class="empty-material-library"><p>Nuk u gjet asnjë material me këto filtra.</p></div>`;
}

document.addEventListener("input", (event) => {
  if (event.target.id === "fontSize") document.documentElement.style.setProperty("--font-scale", event.target.value);
  if (event.target.id === "materialLibrarySearch") filterMaterialLibraryFromControls();
});

document.addEventListener("change", (event) => {
  if (["materialLibraryType", "materialLibraryCategory"].includes(event.target.id)) filterMaterialLibraryFromControls();
  if (event.target.id === "themeColor") document.documentElement.style.setProperty("--primary", event.target.value);
});

function showToolDetails(toolId) {
  const tool = educationalTools.find((item) => item.id === toolId);
  if (!tool) return;
  openModal("Detajet e mjetit", tool.title, `
    <div class="profile-top">
      <div class="tool-image">${tool.image}</div>
      <div>
        <p>${tool.description}</p>
        <div class="badge-row">
          <span class="badge">${translateToolLabel(tool.category)}</span>
          <span class="badge">${tool.ageRange}</span>
          <span class="badge">${translateToolLabel(tool.techLevel)}</span>
          <span class="badge">E hapur</span>
        </div>
      </div>
    </div>
    <h3>Shënime për mësuesin</h3>
    <p>${tool.notes}</p>
    <h3>Video</h3>
    <p>Parapamje video provë: më vonë mund të lidhet një bibliotekë e sigurt videosh ose klip trajnimi.</p>
  `);
}

function generateAACFromInput() {
  const prompt = document.getElementById("aacPrompt")?.value || "I want to teach hand washing.";
  state.lastMaterial = generateAAC(prompt);
  const output = document.getElementById("aacOutput");
  if (output) output.innerHTML = renderMaterial(state.lastMaterial);
  toast("Materialet AAC u krijuan.");
}

async function copyMaterial() {
  const content = state.route === "aac" || state.route === "boards"
    ? materialToMarkdown(state.lastMaterial)
    : root.innerText;
  try {
    await navigator.clipboard.writeText(content);
    toast("U kopjua në clipboard.");
  } catch {
    toast("Kopjimi u bllokua nga shfletuesi, por përmbajtja është e dukshme në ekran.");
  }
}

function enableMaterialEditing() {
  document.querySelectorAll(".material-card, .board-cell").forEach((node) => node.setAttribute("contenteditable", "true"));
  toast("Kartat e materialeve tani mund të ndryshohen.");
}

function selectMood(button) {
  state.selectedMood = button.textContent.trim();
  document.querySelectorAll(".mood-button").forEach((item) => item.classList.remove("active"));
  button.classList.add("active");
}

function addProgressEntry(formData) {
  const entry = createProgressEntry({
    date: formData.get("date"),
    goal: formData.get("goal"),
    result: formData.get("result")
  });
  entry.studentId = state.currentStudent.id;
  entry.studentName = state.currentStudent.name;
  entry.authorId = activeUser?.id || state.currentStudent?.teacherId || "admin-demo";
  state.progressEntries.push(entry);
  persistProgress();
  state.activity.unshift({ title: "Rezultati u regjistrua", detail: `${entry.goal}: ${entry.result}` });
  refreshDerivedState();
  toast("Rezultati u ruajt dhe është gati për raportin e prindërve.");
  navigate("progress");
}

function renderParentReport() {
  const student = state.currentStudent;
  if (student) {
    const snapshot = { ...generateParentReport(student, state.progressEntries), generatedAt: new Date().toISOString() };
    state.reportsByStudent[student.id] = {
      ...snapshot,
      updatedAt: snapshot.generatedAt,
      updatedBy: activeUser?.id || "teacher"
    };
    persistReports();
  }
  toast("Raporti për prindër u rifreskua nga të dhënat aktuale të progresit.");
  navigate("reports");
}

async function sendCoachMessage(message) {
  const clean = message.trim();
  if (!clean) return;
  state.chatMessages.push({ role: "teacher", text: clean, time: new Date() });
  navigate("coach");
  const log = document.getElementById("chatLog");
  log.insertAdjacentHTML("beforeend", `<div class="message ai" id="typingMessage">${atlasAvatar("small")}<div class="message-bubble atlas-bubble"><span class="spinner" style="width:1.2rem;height:1.2rem;border-width:2px;"></span> Atlas po mendon...</div></div>`);
  scrollChatToBottom();
  let response = "";
  try {
    response = await streamTeacherCoach(clean, atlasChatSessionId, (partialText) => {
      response = partialText;
      const bubble = document.querySelector("#typingMessage .message-bubble");
      if (bubble) bubble.innerHTML = `${renderMarkdown(partialText)}<span class="streaming-cursor" aria-hidden="true"></span>`;
      scrollChatToBottom();
    }, state.chatMessages.map((item) => ({ role: item.role, text: item.text })), { role: activeRole, activePage: state.route });
  } catch (error) {
    console.error("Gemini chat unavailable; local fallback used.", error);
    response = `**Po të përgjigjem me mënyrën rezervë të Atlasit.**\n\n${await teacherCoach(clean, state.currentStudent)}`;
    toast("Lidhja me Atlas AI dështoi; u përdor përgjigjja rezervë.");
  }
  state.chatMessages.push({ role: "ai", text: response, time: new Date() });
  navigate("coach");
}

function persistProgress() {
  safeLocalSet("atlas-progress", JSON.stringify(state.progressByStudent));
  void persistServerState({ progressByStudent: state.progressByStudent });
}

function renderMessage(message) {
  const avatarMarkup = message.role === "teacher"
    ? `<div class="avatar teacher-avatar" aria-hidden="true">TC</div>`
    : atlasAvatar("small");
  const bubbleClass = message.role === "teacher" ? "" : " atlas-bubble";
  return `
    <article class="message ${message.role}">
      ${avatarMarkup}
      <div class="message-bubble${bubbleClass}">
        ${renderMarkdown(message.text)}
        <time>${new Date(message.time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>
      </div>
    </article>
  `;
}

function atlasAvatar(size = "small") {
  return `
    <div class="atlas-avatar ${size === "large" ? "atlas-avatar-large" : ""}" aria-label="Avatari i Atlasit" role="img">
      <img src="assets/images/atlas-standing-widget.png" alt="" />
    </div>
  `;
}

function scrollChatToBottom() {
  const log = document.getElementById("chatLog");
  if (log) log.scrollTop = log.scrollHeight;
}

function handleSearch() {
  const query = searchInput.value.trim().toLowerCase();
  if (!query) {
    searchResults.classList.add("hidden");
    searchResults.innerHTML = "";
    return;
  }
  const items = [
    ...state.students.map((student) => ({ title: `${student.name} ${student.initials}`, detail: student.learningStyle, route: "students" })),
    ...educationalTools.map((tool) => ({ title: tool.title, detail: `${tool.category}: ${tool.goal}`, route: "tools" })),
    { title: "Raport për prindër", detail: `Përditësim i thjeshtë për familjen e ${state.currentStudent.name}`, route: "reports" }
  ].filter((item) => `${item.title} ${item.detail}`.toLowerCase().includes(query));

  searchResults.innerHTML = `<strong>${items.length} rezultat${items.length === 1 ? "" : "e"}</strong>${items.slice(0, 6).map((item) => `<button class="search-result" data-route="${item.route}"><strong>${item.title}</strong><br><span>${item.detail}</span></button>`).join("")}`;
  searchResults.classList.remove("hidden");
}

function toggleTheme() {
  state.theme = state.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = state.theme;
  toast(`U aktivizua modaliteti ${state.theme === "dark" ? "i errët" : "i çelët"}.`);
}

function clearMemory() {
  state.students = state.students.slice(0, 1);
  state.currentStudent = state.students[0];
  state.completedGoals.clear();
  state.scheduleByStudent = Object.fromEntries(state.students.map((student) => [student.id, createInitialSchedule()]));
  state.progressByStudent = { [state.currentStudent.id]: [] };
  state.progressEntries = state.progressByStudent[state.currentStudent.id];
  refreshDerivedState();
  state.activity = [{ title: "Memoria u pastrua", detail: "Në këtë sesion mbetet vetëm nxënësi shembull." }];
  toast("Të dhënat e sesionit në memorie u pastruan.");
  navigate("dashboard");
}

function openModal(eyebrow, title, body) {
  modalEyebrow.textContent = eyebrow;
  modalTitle.textContent = title;
  modalBody.innerHTML = body;
  modalBackdrop.classList.remove("hidden");
  modalBackdrop.querySelector(".modal-close").focus();
}

function closeModal() {
  modalBackdrop.classList.add("hidden");
}

function toast(message) {
  const node = document.createElement("div");
  node.className = "toast";
  node.textContent = message;
  toastRegion.append(node);
  setTimeout(() => node.remove(), 3200);
}

function initials(name) {
  return name.split(/\s+/).slice(0, 2).map((part) => part[0]).join("").toUpperCase();
}

function field(label, control) {
  return `<label class="field"><span>${label}</span>${control}</label>`;
}

function select(id, options) {
  return `<select id="${id}">${options.map((option) => {
    const item = typeof option === "string" ? { value: option, label: option } : option;
    return `<option value="${item.value}">${item.label}</option>`;
  }).join("")}</select>`;
}

function translateToolLabel(value) {
  const labels = {
    All: "Të gjitha",
    Free: "Falas",
    Easy: "E lehtë",
    Medium: "Mesatare",
    AAC: "AAC",
    PECS: "PECS",
    "Visual schedules": "Oraret vizuale",
    Timers: "Kohëmatës",
    "Token boards": "Tabela me tokenë",
    "Noise-canceling headphones": "Kufje për ulje zhurme",
    "Fine motor games": "Lojëra për motorikë fine",
    "Emotional regulation": "Rregullim emocional",
    "Functional communication": "Komunikim funksional",
    Requesting: "Kërkesa",
    Transitions: "Kalime",
    "Executive functioning": "Funksionim ekzekutiv",
    "Positive reinforcement": "Përforcim pozitiv",
    "Sensory regulation": "Rregullim shqisor",
    "Fine motor": "Motorikë fine",
    "Self-regulation": "Vetërregullim",
    "No tech": "Pa teknologji",
    "Low tech": "Teknologji e thjeshtë",
    "Mid tech": "Teknologji mesatare"
  };
  return labels[value] || value;
}

function slider(name, label, value) {
  return `
    <label class="field">
      <span>${label}</span>
      <div class="slider-row">
        <input type="range" name="${name}" min="0" max="100" value="${value}" />
        <output>${value}%</output>
      </div>
    </label>
  `;
}

function progressMetric(label, value) {
  return `
    <div class="field" style="margin-bottom:0.8rem;">
      <span>${label}</span>
      <div class="progress-bar"><span style="width:${value}%"></span></div>
    </div>
  `;
}
