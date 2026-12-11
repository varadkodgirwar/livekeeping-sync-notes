/**
 * LiveKeeping: add a NOTE (comment) to "Data Syncing Requests" tickets once
 * the company's sync has completed AFTER the ticket was raised.
 *
 * Unlike livekeeping-auto-resolve, this NEVER closes/resolves a ticket. It
 * only writes a note on the case, in this format:
 *
 *   now syncing working for "<company name>" and company id "<company id>"
 *   and last synced date "<last synced date>" and sync status flag completed
 *
 * Each ticket is noted only once (a ticket that already has a
 * "now syncing working for" note is skipped), so hourly runs don't spam.
 *
 * Required secrets / env vars (GitHub Actions secrets):
 *   CRM_EMAIL, CRM_PASSWORD   - CRM staff login
 *   WEBVIEW_CODE              - fixed code portion of the Web View link
 * Optional:
 *   DRY_RUN=false             - actually write notes (default: true = log only)
 *   RESOLVER_NAME, CRM_OWNER_ID
 */

const { chromium } = require('playwright');
const crypto = require('crypto');

const CONFIG = {
  DRY_RUN: process.env.DRY_RUN !== 'false',

  // TEMPORARY TEST OVERRIDE: set ISSUE_CATEGORY_OVERRIDE to 'ANY' (as a
  // workflow input / env var) to test the pipeline on a ticket of any
  // category when no real Data Syncing ticket exists yet. Revert to the
  // normal run by leaving this unset / 'Data Syncing Requests'.
  ISSUE_CATEGORY:
    process.env.ISSUE_CATEGORY_OVERRIDE && process.env.ISSUE_CATEGORY_OVERRIDE !== 'Data Syncing Requests'
      ? process.env.ISSUE_CATEGORY_OVERRIDE
      : 'Data Syncing Requests',
  SYNC_COMPLETED_VALUE: 'completed',

  // Optional: only process this one ticket (case number or case id). For safe live tests.
  ONLY_CASE: String(process.env.ONLY_CASE || '').trim(),
  NOTE_MARKER: /now syncing working for/i,

  RESOLVER_NAME: process.env.RESOLVER_NAME || 'Varad Rajeshwar Kodgirwar',
  OWNER_ID: process.env.CRM_OWNER_ID || '6ad9ec5927dca2039b14d2f5',

  LOGIN_URL: 'https://crmgoapi.livekeeping.com/auth/login',
  LIST_URL: 'https://crmgoapi.livekeeping.com/cases/getCases',
  CASE_URL: 'https://crmgoapi.livekeeping.com/cases/getCase',
  ACTIVITY_URL: 'https://crmgoapi.livekeeping.com/agent/getAgentActivity',
  CUSTOMER_URL: 'https://crmgoapi.livekeeping.com/customer/getCustomer',
  UPDATE_URL: 'https://crmgoapi.livekeeping.com/cases/updateCase',
  ADD_ACTIVITY_URL: 'https://crmgoapi.livekeeping.com/agent/addAgentActivity',
  COMPANIES_URL: 'https://goapi.livekeeping.com/v1/companies/getCompanies',

  WEBVIEW_BASE: 'https://www.livekeeping.com/?t=',
  WEBVIEW_CODE: process.env.WEBVIEW_CODE || '',

  PAGE_SIZE: 100,
  COMPANY_REGEX: /company\s*name\s*[-–—:=]+\s*([^\r\n]+)/i,

  TOKEN_WAIT_MS: 20000,
  TOKEN_POLL_MS: 500,
};

let crmToken = null;

/* ========================= CRM login ========================= */

async function crmLogin() {
  const email = process.env.CRM_EMAIL;
  const password = process.env.CRM_PASSWORD;
  if (!email || !password) {
    throw new Error('Set CRM_EMAIL and CRM_PASSWORD as secrets/env vars.');
  }

  const res = await fetch(CONFIG.LOGIN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email,
      password,
      loginUrl: 'https://crm.livekeeping.com/oldLogin',
      ownerId: null,
      platform: 'Win32',
      browser:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
      deviceId: crypto.randomUUID(),
      requestFrom: 'CRM',
      status: 'Success',
    }),
  });

  if (!res.ok) {
    throw new Error(`CRM login failed: ${res.status} ${await res.text().catch(() => '')}`);
  }
  const json = await res.json();
  const tokens = json.data && json.data.accessToken;
  const token = Array.isArray(tokens) ? tokens[tokens.length - 1] : tokens;
  if (!token) throw new Error('CRM login OK but no accessToken in response.');
  return token;
}

async function getCrmToken(force) {
  if (!force && crmToken) return crmToken;
  crmToken = await crmLogin();
  return crmToken;
}

async function crmPost(url, body) {
  const doCall = async (token) =>
    fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        token,
      },
      body: JSON.stringify(body),
    });

  let token = await getCrmToken(false);
  let res = await doCall(token);
  if (res.status === 401 || res.status === 403) {
    token = await getCrmToken(true);
    res = await doCall(token);
  }
  return res;
}

/* ========================= Helpers ========================= */

function norm(s) {
  return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function cleanName(s) {
  return norm(String(s || '').replace(/\s*-\s*\(\s*from[^)]*\)/gi, ''));
}

function toMs(value) {
  const s = String(value || '').trim();
  if (!s) return 0;
  // The CRM's APIs return naive "YYYY-MM-DD HH:mm:ss" timestamps that are
  // already in IST, with no timezone suffix. GitHub Actions runners run in
  // UTC, so Date.parse() would otherwise treat these as UTC and shift them
  // by +5:30 - pin them to IST explicitly unless a zone is already present.
  const hasZone = /[zZ]|[+-]\d\d:\d\d$/.test(s);
  const iso = s.replace(' ', 'T') + (hasZone ? '' : '+05:30');
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

function categoryOf(t) {
  return t.issueCategory || t.issueCategoryName || t.category || '';
}

function fmtIST(ms) {
  // en-CA gives YYYY-MM-DD; swap in HH:mm:ss from the same formatter.
  const d = new Date(ms);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(d).reduce((o, p) => ((o[p.type] = p.value), o), {});
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

/* ========================= Tickets ========================= */

async function fetchSyncTickets() {
  const testAnyCategory = CONFIG.ISSUE_CATEGORY === 'ANY';
  if (testAnyCategory) {
    console.log('TEST MODE: ISSUE_CATEGORY_OVERRIDE=ANY — category filter is OFF. Remove this override for real runs.');
  }

  const all = [];
  let start = 0;
  let total = 0;

  while (true) {
    const res = await crmPost(CONFIG.LIST_URL, {
      actionType: 'LIST', agents: [], department: 'Technical',
      designation: 'Agent', endDate: '', startDate: '',
      startLimit: start, endLimit: start + CONFIG.PAGE_SIZE,
      filterApplied: true, filterByDateField: '', filterByOpt: 'equals',
      filterByStatus: 'inProgress',
      issueCategory: testAnyCategory ? '' : CONFIG.ISSUE_CATEGORY,
      ocr: false, orderBy: '-1', origins: [],
      ownerId: CONFIG.OWNER_ID, platform: '', requestFrom: 'CRM',
      searchSubjectValue: '', searchTerm: '', sla: '', sortBy: 'createdAt',
      sourceTeam: '', supportAgent: '',
      technicalTeam: 'Team Tally Connector', whatsAppMessage: false,
    });

    if (!res.ok) throw new Error(`getCases ${res.status} ${await res.text().catch(() => '')}`);
    const json = await res.json();
    const list = (json.data && json.data.list) || [];
    all.push(...list);
    total = (json.data && json.data.totalCount) || list.length;
    start += CONFIG.PAGE_SIZE;
    if (!list.length || all.length >= total) break;
  }

  console.log(`Tickets returned by CRM: ${all.length}`);

  if (testAnyCategory) {
    // In test mode, only skip tickets that have no note at all — don't
    // filter by category, and never resolve for real (DRY_RUN stays on).
    // Capped to keep test runs short (avoids logging into many customers).
    const TEST_MAX = 5;
    if (all.length > TEST_MAX) {
      console.log(`TEST MODE: capping to the first ${TEST_MAX} tickets (of ${all.length}).`);
    }
    return all.slice(0, TEST_MAX);
  }

  const want = norm(CONFIG.ISSUE_CATEGORY);
  const kept = all.filter((t) => norm(categoryOf(t)) === want);
  if (all.length && !kept.length) {
    console.log(`No ticket matched the category. First ticket's category field: "${categoryOf(all[0])}"`);
  }
  return kept;
}

async function getEntries(ticket) {
  const res = await crmPost(CONFIG.ACTIVITY_URL, {
    caseId: ticket.caseId,
    filterBy: 'support',
    ownerId: CONFIG.OWNER_ID,
    requestFrom: 'CRM',
    _userId: ticket.userId,
  });
  if (!res.ok) throw new Error(`getAgentActivity ${res.status}`);
  const json = await res.json();
  if (!json || !Array.isArray(json.data) || json.data.length === 0) return null;
  return json.data
    .filter((a) => a.actionType === 'note')
    .map((a) => ({ author: a.ownerName, note: a.actionValue, time: a.createdDate }));
}

function companyFromNotes(entries) {
  const sorted = [...entries].sort((a, b) => toMs(b.time) - toMs(a.time));
  for (const e of sorted) {
    const m = String(e.note || '').match(CONFIG.COMPANY_REGEX);
    if (m && m[1].trim()) return m[1].trim();
  }
  return '';
}

/**
 * The getCases LIST endpoint does not reliably give us the ticket's real
 * creation time - for some tickets its createdAt-ish fields end up equal to
 * techTeamTransferDate (when the case was transferred to this team), which
 * is NOT when the issue was raised. The single-ticket getCase endpoint has
 * an authoritative "createdAt" field, so we fetch that directly and use it
 * as the issue time whenever it's available.
 */
async function getCaseCreatedAt(ticket) {
  try {
    const res = await crmPost(CONFIG.CASE_URL, {
      caseId: ticket.caseId,
      department: 'Technical',
      requestFrom: 'CRM',
      ownerId: CONFIG.OWNER_ID,
    });
    if (!res.ok) return null;
    const json = await res.json();
    const createdAt = json.data && json.data.createdAt;
    return createdAt ? (toMs(createdAt) || null) : null;
  } catch (e) {
    return null;
  }
}

function issueTime(ticket, entries, authoritativeCreatedMs) {
  if (authoritativeCreatedMs) return authoritativeCreatedMs;
  // Fallback only - should rarely be hit now that getCaseCreatedAt() is
  // called first. Kept in case getCase ever fails to return createdAt.
  const created = ticket.createdAt || ticket.createdDate || ticket.caseDate;
  const ms = toMs(created);
  if (ms) return ms;
  const times = entries.map((e) => toMs(e.time)).filter(Boolean);
  return times.length ? Math.min(...times) : 0;
}

/**
 * The Web View link embeds lkpCustomerId, not the plain customerId
 * (ticket.userId). For most customers these are the same value, but for
 * some they differ (e.g. linked/legacy accounts) — using the wrong one
 * would silently log into the wrong account or fail. getCustomer already
 * works with ticket.userId and returns lkpCustomerId in its response.
 */
async function getLkpCustomerId(ticket) {
  const res = await crmPost(CONFIG.CUSTOMER_URL, {
    _userId: ticket.userId,
    requestFrom: 'CRM',
    ownerId: CONFIG.OWNER_ID,
  });
  if (!res.ok) throw new Error(`getCustomer ${res.status}`);
  const json = await res.json();
  const lkpId = json.data && json.data.lkpCustomerId;
  return lkpId || ticket.userId; // fall back if the field is ever missing
}

/* ========================= Web View login (Playwright) ========================= */

/**
 * Returns { webToken, sessionCustomerId } or null if login never produced
 * a token. sessionCustomerId is read from the page's own localStorage
 * after login, rather than assumed — the id we logged in WITH
 * (lkpCustomerId) is not always the id the resulting session is scoped
 * to for other calls like getCompanies (confirmed: they can differ).
 */
async function getWebAuthToken(browser, loginCustomerId) {
  if (!CONFIG.WEBVIEW_CODE) throw new Error('WEBVIEW_CODE is not set.');

  const context = await browser.newContext();
  const page = await context.newPage();
  const link = CONFIG.WEBVIEW_BASE + CONFIG.WEBVIEW_CODE + loginCustomerId + '&s=sf';

  try {
    await page.goto(link, { waitUntil: 'load', timeout: 30000 }).catch(() => {});

    const start = Date.now();
    while (Date.now() - start < CONFIG.TOKEN_WAIT_MS) {
      const result = await page.evaluate(() => {
        try {
          const webToken = window.localStorage.getItem('webAuthToken');
          if (!webToken) return null;
          // localStorage.customerId is a plain id string (e.g. "68f5...04"),
          // not JSON - confirmed by real runs where JSON.parse() on it threw
          // immediately. Some older/odd sessions may still JSON-encode it
          // (e.g. {"id": "..."}), so try that first and fall back to the
          // raw value as-is.
          const rawCustomerId = window.localStorage.getItem('customerId');
          let sessionCustomerId = rawCustomerId || null;
          if (rawCustomerId) {
            try {
              const parsed = JSON.parse(rawCustomerId);
              if (parsed && typeof parsed === 'object') {
                sessionCustomerId = parsed.id || parsed._id || rawCustomerId;
              } else if (typeof parsed === 'string') {
                sessionCustomerId = parsed;
              }
            } catch (e) { /* not JSON - keep the raw string as-is */ }
          }
          return { webToken, sessionCustomerId };
        } catch (e) { return null; }
      }).catch(() => null);
      if (result) return result;
      await page.waitForTimeout(CONFIG.TOKEN_POLL_MS);
    }
    return null;
  } finally {
    await context.close();
  }
}

/* ========================= Companies ========================= */

/**
 * getCompanies needs "the id this web session is scoped to", which isn't
 * reliably predictable up front (ticket.userId, lkpCustomerId and the
 * session's own localStorage.customerId can all differ for the same
 * customer). Try each distinct candidate in order until one works, so a
 * single wrong guess doesn't turn into a false AUTHENTICATION_FAILED.
 */
async function findCompanyAnyId(webToken, candidateIds, name) {
  let lastErr = null;
  for (const id of candidateIds) {
    try {
      return await findCompany(webToken, id, name);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('getCompanies failed for all candidate ids');
}

async function findCompany(webToken, customerId, name) {
  const res = await fetch(CONFIG.COMPANIES_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', token: webToken },
    body: JSON.stringify({ _userId: customerId, requestFrom: 'WEB' }),
  });

  if (!res.ok) {
    throw new Error(`getCompanies ${res.status} ${(await res.text().catch(() => '')).slice(0, 150)}`);
  }

  const json = await res.json();
  const list = (json.data && json.data.list) || [];
  const wantRaw = norm(name);
  const want = cleanName(name);

  let partial = null;
  const names = [];

  for (const item of list) {
    const c = item.companyData || {};
    names.push(c.companyName);
    const cands = [c.companyName, c.basicCompanyName].map(cleanName).filter(Boolean);
    if (cands.includes(want) || cands.includes(wantRaw)) return c;
    if (cands.some((n) => n.startsWith(want) || want.startsWith(n))) {
      partial = partial === null ? c : false;
    }
  }
  if (partial) return partial;

  console.log(`Companies of this customer: ${names.join(' | ')}`);
  return null;
}

/* ========================= Add note ========================= */

function companyIdOf(c) {
  return c.companyId || c.companyGuid || c.guid || c._id || c.id || c.companyID || '';
}

function buildNote(cmp, companyName) {
  const name = cmp.companyName || companyName;
  const id = companyIdOf(cmp);
  const last = cmp.lastSyncDate || '';
  return `now syncing working for "${name}" and company id "${id}" and last synced date "${last}" and sync status flag completed`;
}

async function getCaseData(ticket) {
  const res = await crmPost(CONFIG.CASE_URL, {
    caseId: ticket.caseId,
    department: 'Technical',
    requestFrom: 'CRM',
    ownerId: CONFIG.OWNER_ID,
  });
  if (!res.ok) throw new Error(`getCase ${res.status}`);
  const json = await res.json();
  if (!json || !json.data) throw new Error('getCase returned no data');
  return json.data;
}

/**
 * Mirrors what the CRM's own "Update Details -> Save" button does. It sends
 * TWO requests: updateCase (updates the case record) and addAgentActivity
 * (creates the entry in the notes timeline). Status stays "In Progress".
 */
async function addNote(ticket, noteText) {
  if (CONFIG.ISSUE_CATEGORY === 'ANY') {
    throw new Error('Refusing to write note: ISSUE_CATEGORY_OVERRIDE=ANY test mode is active.');
  }
  const c = await getCaseData(ticket);
  const now = new Date();
  const oldNote = c.note || '';

  // Same shape the CRM UI sends. Current values come from the live case
  // record (never blanked), including existing images so none get wiped.
  const casePayload = {
    anyDeskNumber: c.anyDeskNumber || '',
    caseId: ticket.caseId,
    caseOwnerId: c.caseOwnerId || '',
    caseOwnerName: c.caseOwnerName || '',
    countryCode: ticket.countryCode || '+91',
    customerMobile: String(c.customerMobile || '').replace(/^\+\d+\s*/, ''),
    customerName: c.customerName || '',
    description: c.description || '',
    duplicateOrNat: c.duplicateOrNat || '',
    followUpDateTime: c.followUpDateTime || '',
    images: Array.isArray(c.images) ? c.images : [],
    issueCategory: c.issueCategory || CONFIG.ISSUE_CATEGORY,
    issueSubCategory: c.issueSubCategory || '',
    note: noteText,
    ocr: !!c.ocr,
    origin: c.origin || '',
    ownerId: CONFIG.OWNER_ID,
    ownerName: c.caseOwnerName || '',
    platform: c.platform || '',
    priority: c.priority || '',
    requestFrom: 'CRM',
    sourceTeam: c.sourceTeam || '',
    sourceUrl: c.sourceUrl || '',
    status: 'In Progress',
    subject: c.subject || '',
    technicalTeam: c.technicalTeam || 'Team Tally Connector',
    updatedAt: fmtIST(now.getTime()),
    updatedById: CONFIG.OWNER_ID,
    updatedByName: CONFIG.RESOLVER_NAME,
    userId: ticket.userId,
  };

  if (!casePayload.caseId || !casePayload.userId) throw new Error('Ticket missing caseId or userId.');
  if (String(c.status || '').toLowerCase().replace(/\s+/g, '') !== 'inprogress') {
    throw new Error(`Refusing to write: case status is "${c.status}", not In Progress.`);
  }

  // 1) timeline entry first, so a failure here changes nothing on the case
  const actRes = await crmPost(CONFIG.ADD_ACTIVITY_URL, {
    _userId: ticket.userId,
    agent_log: [{
      caseId: ticket.caseId,
      caseNumber: c.caseNumber || ticket.caseNumber,
      actionType: 'note',
      actionOldValue: oldNote,
      actionValue: noteText,
      activityType: 'Support Activity',
      customerId: ticket.userId,
      ownerId: CONFIG.OWNER_ID,
      ownerName: CONFIG.RESOLVER_NAME,
      remark: '',
      requestFrom: 'CRM',
    }],
    caseDetails: casePayload,
    hotLeadTag: '',
    nextReminderDate: '',
    note: noteText,
    ownerId: CONFIG.OWNER_ID,
    requestFrom: 'CRM',
    status: 'In Progress',
  });
  const actBody = await actRes.text();
  let actJson = {};
  try { actJson = JSON.parse(actBody); } catch (e) { /* ignore */ }
  if (!actRes.ok || actJson.status !== 200) {
    throw new Error(`addAgentActivity failed: ${actRes.status} ${actBody.slice(0, 200)}`);
  }

  // 2) update the case record (header Note field), same as the UI
  const res = await crmPost(CONFIG.UPDATE_URL, casePayload);
  const body = await res.text();
  let json = {};
  try { json = JSON.parse(body); } catch (e) { /* ignore */ }
  if (!res.ok || json.status !== 200) {
    throw new Error(`updateCase failed: ${res.status} ${body.slice(0, 200)}`);
  }
}

/* ========================= Main ========================= */

async function main() {
  console.log(`Starting run | DRY_RUN=${CONFIG.DRY_RUN}${CONFIG.ONLY_CASE ? ` | ONLY_CASE=${CONFIG.ONLY_CASE}` : ''}`);

  const tickets = await fetchSyncTickets();
  console.log(`Data Syncing tickets in progress: ${tickets.length}`);

  let noted = 0;
  let skipped = 0;

  const browser = await chromium.launch();

  try {
    for (const ticket of tickets) {
      const label = ticket.caseNumber || ticket.caseId;
      if (CONFIG.ONLY_CASE &&
          String(ticket.caseNumber) !== CONFIG.ONLY_CASE &&
          String(ticket.caseId) !== CONFIG.ONLY_CASE) {
        continue;
      }
      try {
        const entries = await getEntries(ticket);
        if (!entries) { console.log(`${label}: SKIP no activity`); skipped++; continue; }

        if (entries.some((e) => CONFIG.NOTE_MARKER.test(String(e.note || '')))) {
          console.log(`${label}: SKIP already has a sync note`); skipped++; continue;
        }

        const company = companyFromNotes(entries);
        if (!company) { console.log(`${label}: SKIP no company name in notes`); skipped++; continue; }

        const caseCreatedMs = await getCaseCreatedAt(ticket);
        const issueMs = issueTime(ticket, entries, caseCreatedMs);
        if (!issueMs) { console.log(`${label}: SKIP issue time unknown`); skipped++; continue; }

        const lkpId = await getLkpCustomerId(ticket);
        console.log(`${label}: logging into customer ${ticket.userId} (lkpCustomerId=${lkpId}) via Web View...`);
        const session = await getWebAuthToken(browser, lkpId);
        if (!session) { console.log(`${label}: SKIP could not obtain webAuthToken`); skipped++; continue; }

        // ticket.userId, lkpId and the session's own customerId can each
        // differ for the same customer; try them in order of likelihood
        // rather than betting everything on one guess.
        const candidateIds = [...new Set(
          [session.sessionCustomerId, lkpId, ticket.userId].filter(Boolean)
        )];
        if (candidateIds.length > 1) {
          console.log(`${label}: trying customer ids in order: ${candidateIds.join(', ')}`);
        }

        const cmp = await findCompanyAnyId(session.webToken, candidateIds, company);
        if (!cmp) { console.log(`${label}: SKIP company not matched: ${company}`); skipped++; continue; }

        const status = String(cmp.syncStatus || '').trim().toLowerCase();
        const syncMs = toMs(cmp.lastSyncDate);
        const ok = status === CONFIG.SYNC_COMPLETED_VALUE && syncMs > issueMs;

        console.log(
          `${label} | ${company} | status=${cmp.syncStatus} | lastSync=${cmp.lastSyncDate} ` +
          `| issue=${fmtIST(issueMs)} | note=${ok}`
        );

        if (!ok) { skipped++; continue; }

        const noteText = buildNote(cmp, company);
        if (!companyIdOf(cmp)) {
          console.log(`${label}: company id field not found; company keys: ${Object.keys(cmp).join(', ')}`);
        }

        if (CONFIG.DRY_RUN) {
          console.log(`${label}: [DRY RUN] would add note: ${noteText}`);
          noted++; continue;
        }

        await addNote(ticket, noteText);
        // Safety: confirm the note really shows in the case's notes timeline.
        // If not, stop the whole run so we never repeat-write on every ticket.
        const after = await getEntries(ticket);
        if (!after || !after.some((e) => CONFIG.NOTE_MARKER.test(String(e.note || '')))) {
          throw Object.assign(new Error(`${label}: note saved but NOT visible in notes timeline - stopping run`), { stopRun: true });
        }
        console.log(`${label}: note added: ${noteText}`);
        noted++;
      } catch (e) {
        console.log(`${label}: ERROR ${e.message}`);
        skipped++;
        if (e.stopRun) break;
      }
    }
  } finally {
    await browser.close();
  }

  console.log(`Done. ${CONFIG.DRY_RUN ? 'Would add note' : 'Notes added'}: ${noted} | Skipped: ${skipped}`);
}

main().catch((e) => {
  console.error('FATAL:', e);
  process.exit(1);
});
