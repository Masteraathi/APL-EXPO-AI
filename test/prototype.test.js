const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { createRequestHandler } = require('../local-dev/server');
const { buildSafeMergeResult } = require('../local-dev/geminiExtractor');
const { analyzeCardOcr } = require('../local-dev/cardAnalyzer');

function invokeHandler(handler, method, url, bodyObj, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const req = new PassThrough();
    req.method = method;
    req.url = url;
    req.headers = {
      host: 'localhost:3080',
      'content-type': 'application/json',
      ...extraHeaders,
    };

    const chunks = [];
    let statusCode = 200;
    let headers = {};

    const res = {
      writeHead(code, hdrs = {}) {
        statusCode = code;
        headers = hdrs;
      },
      end(data) {
        if (data) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data)));
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({
          status: statusCode,
          headers,
          text,
          json() {
            return JSON.parse(text);
          },
        });
      },
    };

    Promise.resolve(handler(req, res)).catch(reject);
    if (bodyObj !== undefined) {
      req.end(JSON.stringify(bodyObj));
    } else {
      req.end();
    }
  });
}

function withTempApp(fn, { sheetsFetch, autoLogin = true } = {}) {
  return async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apl-expo-ai-test-'));
    const { handler, store } = createAppServerForTest(tempDir, sheetsFetch);
    let cookie = '';
    const request = async (method, url, body, hdrs = {}) => {
      const mergedHeaders = cookie ? { cookie, ...hdrs } : hdrs;
      const res = await invokeHandler(handler, method, url, body, mergedHeaders);
      const setCookie = res.headers['Set-Cookie'] || res.headers['set-cookie'];
      if (setCookie) {
        const pair = String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(';')[0];
        if (pair.endsWith('=')) {
          cookie = '';
        } else {
          cookie = pair;
        }
      }
      return res;
    };
    const login = async (username = 'admin', passcode = 'apl2027') => {
      return request('POST', '/api/auth/login', { username, passcode });
    };
    try {
      if (autoLogin) {
        const loginRes = await login();
        assert.equal(loginRes.status, 200);
      }
      await fn({ request, rawRequest: (m, u, b, h) => invokeHandler(handler, m, u, b, h), login, tempDir, store });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  };
}

function createAppServerForTest(dataDir, sheetsFetch) {
  return createRequestHandler({ dataDir, sheetsFetch });
}

test('serves login-gated web UI and rejects unauthenticated API access', withTempApp(async ({ rawRequest, request, login, tempDir }) => {
  const htmlRes = await rawRequest('GET', '/');
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.text, /APL EXPO AI/);
  assert.match(htmlRes.text, /id="authGate"/);
  assert.match(htmlRes.text, /id="appShell" class="app-shell hidden"/);
  assert.match(htmlRes.text, /data-theme="light"/);
  assert.match(htmlRes.text, /data-theme-toggle/);
  assert.equal(/First-time access:/i.test(htmlRes.text), false);

  const cssRes = await rawRequest('GET', '/styles.css');
  assert.equal(cssRes.status, 200);
  assert.match(cssRes.text, /--navy/);
  assert.match(cssRes.text, /\[data-theme="light"\]/);
  assert.match(cssRes.text, /\[data-theme="dark"\]/);
  assert.match(cssRes.text, /@keyframes viewEnter/);

  const healthRes = await rawRequest('GET', '/api/health');
  assert.equal(healthRes.status, 200);
  const health = healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.authenticated, false);
  assert.equal('geminiApiKey' in health, false);

  // Protected API routes must reject unauthenticated requests
  for (const [m, u] of [
    ['GET', '/api/bootstrap'],
    ['GET', '/api/enquiries'],
    ['GET', '/api/dashboard'],
    ['GET', '/api/export/csv?table=EXPO_ENQUIRIES'],
    ['POST', '/api/master/sales-team'],
  ]) {
    const unauth = await rawRequest(m, u, m === 'POST' ? { name: 'Blocked' } : undefined);
    assert.equal(unauth.status, 401, `${m} ${u} should require auth`);
  }

  // Wrong passcode fails
  const badLogin = await request('POST', '/api/auth/login', { username: 'admin', passcode: 'wrong123' });
  assert.equal(badLogin.status, 401);

  // Valid login issues HttpOnly cookie and unlocks protected endpoints
  const goodLogin = await login('admin', 'apl2027');
  assert.equal(goodLogin.status, 200);
  assert.equal(goodLogin.json().authenticated, true);
  assert.match(String(goodLogin.headers['Set-Cookie']), /HttpOnly/);

  const bootAfter = await request('GET', '/api/bootstrap');
  assert.equal(bootAfter.status, 200);

  // Capture old cookie before changing passcode
  const oldCookieRes = await request('GET', '/api/auth/me');
  assert.equal(oldCookieRes.json().authenticated, true);

  // Change passcode -> updates credentials and invalidates older sessions
  const oldReqRes = await login('admin', 'apl2027');
  const staleCookie = String(oldReqRes.headers['Set-Cookie']).split(';')[0];

  const changeRes = await request('POST', '/api/auth/change-passcode', {
    currentPasscode: 'apl2027',
    newPasscode: 'NewExpo#2027',
    newUsername: 'expo-lead',
  });
  assert.equal(changeRes.status, 200);
  assert.equal(changeRes.json().user.username, 'expo-lead');
  assert.equal(changeRes.json().isDefaultPasscode, false);

  // Stale session cookie from before passcode change is rejected
  const staleCheck = await rawRequest('GET', '/api/enquiries', undefined, { cookie: staleCookie });
  assert.equal(staleCheck.status, 401);

  // Logout clears access
  const logoutRes = await request('POST', '/api/auth/logout', {});
  assert.equal(logoutRes.status, 200);
  const afterLogout = await request('GET', '/api/enquiries');
  assert.equal(afterLogout.status, 401);

  // Login with new credentials succeeds
  const relogin = await login('expo-lead', 'NewExpo#2027');
  assert.equal(relogin.status, 200);
  assert.equal((await request('GET', '/api/enquiries')).status, 200);

  for (const name of [
    'EXPO_ENQUIRIES.csv',
    'PRODUCT_CATEGORIES.csv',
    'SALES_TEAM.csv',
    'ENQUIRY_CATEGORIES.csv',
  ]) {
    assert.equal(fs.existsSync(path.join(tempDir, name)), true, `${name} should exist`);
  }
}, { autoLogin: false }));

test('card analyzer parses spatial OCR lines, PIN state, phones, and industrial categories', () => {
  const analysis = analyzeCardOcr({
    frontLines: [
      { text: 'ZENITH PRECISION CASTINGS PVT. LTD.', y: 40, height: 28 },
      { text: 'Ramesh Nair', y: 110, height: 30 },
      { text: 'Head of Maintenance & Production', y: 145, height: 20 },
      { text: 'Tel: 020-27123456  Mob: +91 98220 99887', y: 200, height: 18 },
      { text: 'Email: ramesh.nair@zenithcastings.in', y: 230, height: 18 },
      { text: 'Plot J-18, MIDC Bhosari, Pune 411026', y: 270, height: 16 },
    ],
    backLines: [
      { text: 'CNC Machining, Sealed Quench Heat Treatment & Die Casting', y: 60, height: 22 },
    ],
  });

  assert.equal(analysis.companyName, 'ZENITH PRECISION CASTINGS PVT. LTD.');
  assert.equal(analysis.contactPerson, 'Ramesh Nair');
  assert.equal(analysis.designation, 'Head of Maintenance & Production');
  assert.equal(analysis.mobile, '+91 98220 99887');
  assert.equal(analysis.email, 'ramesh.nair@zenithcastings.in');
  assert.equal(analysis.stateRegion, 'Maharashtra');
  assert.equal(analysis.website, 'www.zenithcastings.in');
  assert.ok(analysis.suggestedCategories.includes('Metalworking Fluids'));
  assert.ok(analysis.suggestedCategories.includes('Heat Treatment Oils'));
});

test('card analyzer handles taglines, pipe-packed lines, inline designations, and OCR digit noise', () => {
  const analysis = analyzeCardOcr({
    frontLines: [
      { text: 'BHARAT FORGE', y: 20, height: 26 },
      { text: 'SYSTEMS PVT. LTD.', y: 48, height: 24 },
      { text: 'ISO 9001:2015 Certified Company', y: 78, height: 14 },
      { text: 'Suresh Deshmukh - VP Manufacturing', y: 120, height: 22 },
      { text: 'M: +91 9822O 55421 | E: s.deshmukh@bharatforgesys.in | W: www.bharatforgesys.in', y: 170, height: 16 },
      { text: 'Plot B-14, MIDC Chakan, Pune 410501', y: 210, height: 16 },
    ],
  });

  assert.equal(analysis.companyName, 'BHARAT FORGE SYSTEMS PVT. LTD.');
  assert.equal(analysis.contactPerson, 'Suresh Deshmukh');
  assert.equal(analysis.designation, 'VP Manufacturing');
  assert.equal(analysis.mobile, '+91 98220 55421');
  assert.equal(analysis.email, 's.deshmukh@bharatforgesys.in');
  assert.equal(analysis.website, 'www.bharatforgesys.in');
  assert.equal(analysis.stateRegion, 'Maharashtra');
});

test('non-destructive AI extraction preserves verified fields and surfaces conflicts', withTempApp(async ({ request }) => {
  const merged = buildSafeMergeResult(
    {
      companyName: 'New AI Co',
      contactPerson: 'Ravi Verma',
      mobile: '+91 99999 00000',
      email: 'ravi@newai.in',
    },
    {
      companyName: 'Old Draft Co',
      mobile: '+91 98231 55420',
    },
    {
      mobile: true,
    }
  );
  assert.equal(merged.merged.mobile, '+91 98231 55420');
  assert.equal(merged.merged.companyName, 'New AI Co');
  assert.equal(merged.conflicts.length, 1);
  assert.equal(merged.conflicts[0].field, 'mobile');

  const cardSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="350">
    <text x="20" y="50">APEX TOOLING INDUSTRIES LLP</text>
    <text x="20" y="100">Vikram Joshi</text>
    <text x="20" y="130">Senior Plant Manager</text>
    <text x="20" y="180">M: +91 98111 22334</text>
    <text x="20" y="210">E: vikram@apextooling.in</text>
    <text x="20" y="250">Sector 8, IMT Manesar, Gurugram 122051</text>
  </svg>`;
  const frontDataUrl =
    'data:image/svg+xml;base64,' + Buffer.from(cardSvg, 'utf8').toString('base64');

  const res = await request('POST', '/api/extract-card', {
    frontCardImage: frontDataUrl,
    existingFields: { mobile: '+91 90000 11111' },
    verifiedFields: { mobile: true },
  });
  assert.equal(res.status, 200);
  const payload = res.json();
  assert.equal(payload.extracted.mobile, '+91 90000 11111');
  assert.equal(payload.extracted.companyName, 'APEX TOOLING INDUSTRIES LLP');
  assert.equal(payload.extracted.contactPerson, 'Vikram Joshi');
  assert.equal(payload.extracted.stateRegion, 'Haryana');
  assert.equal(payload.conflicts.length, 1);
}));

test('validates contact format, creates enquiry with unique ID, and syncs category links', withTempApp(async ({ request }) => {
  const badRes = await request('POST', '/api/enquiries', {
    enquiryDate: '2027-01-22',
    companyName: 'Test Metals Ltd',
    contactPerson: 'Asha Iyer',
    mobile: '123',
    email: 'not-an-email',
    aiExtractedUsed: true,
    productCategories: ['Industrial Lubricants'],
    visitPriority: 'HIGH',
  });
  assert.equal(badRes.status, 400);
  const badBody = badRes.json();
  assert.ok(badBody.errors.mobile);
  assert.ok(badBody.errors.email);

  const spRes = await request('POST', '/api/master/sales-team', {
    name: 'Rajesh Kulkarni',
    email: 'rajesh@apllubes.in',
    phone: '+91 98220 44110',
    region: 'Maharashtra',
  });
  assert.equal(spRes.status, 201);
  const spId = spRes.json().salesperson.id;

  const createRes = await request('POST', '/api/enquiries', {
    enquiryDate: '2027-01-22',
    companyName: 'Test Metals Ltd',
    contactPerson: 'Asha Iyer',
    designation: 'Plant Manager',
    mobile: '+91 98765 43210',
    email: 'asha@testmetals.in',
    location: 'MIDC Bhosari, Pune, Maharashtra',
    aiExtractedUsed: true,
    productCategories: ['Industrial Lubricants', 'Rust Preventives'],
    enquiryRemarks: 'Needs 1,000L hydraulic oil trial.',
    visitPriority: 'HIGH',
    tentativeVisitDate: '2027-02-10',
    assignedSalespersonId: spId,
  });
  assert.equal(createRes.status, 201);
  const { enquiry } = createRes.json();
  assert.match(enquiry.enquiryId, /^APL-2027-\d{4}$/);
  assert.equal(enquiry.expoName, 'IMTEX-2027');
  assert.equal(enquiry.stateRegion, 'Maharashtra');
  assert.equal(enquiry.enquiryStatus, 'Visit Planned');

  const dupRes = await request('POST', '/api/enquiries/check-duplicate', {
    mobile: '9876543210',
  });
  const dupData = dupRes.json();
  assert.equal(dupData.matches.length, 1);
  assert.equal(dupData.matches[0].enquiryId, enquiry.enquiryId);

  const csvRes = await request('GET', '/api/export/csv?table=ENQUIRY_CATEGORIES');
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.text, new RegExp(`${enquiry.enquiryId},CAT-01,Industrial Lubricants`));
  assert.match(csvRes.text, new RegExp(`${enquiry.enquiryId},CAT-05,Rust Preventives`));
}));

test('starts with zero example queries and updates follow-up history, dashboard metrics, and masters', withTempApp(async ({ request }) => {
  const initialList = await request('GET', '/api/enquiries');
  assert.equal(initialList.status, 200);
  assert.equal(initialList.json().enquiries.length, 0);

  const createdRes = await request('POST', '/api/enquiries', {
    enquiryDate: '2027-01-22',
    companyName: 'Vardhman Precision Fasteners Ltd.',
    contactPerson: 'Arvind Chawla',
    mobile: '+91 98140 77321',
    email: 'arvind@vardhmanfasteners.in',
    location: 'Focal Point, Ludhiana, Punjab 141010',
    productCategories: ['Metalworking Fluids', 'Rust Preventives'],
    visitPriority: 'HIGH',
  });
  assert.equal(createdRes.status, 201);
  const createdId = createdRes.json().enquiry.enquiryId;

  const spRes = await request('POST', '/api/master/sales-team', {
    name: 'Harpreet Singh Gill',
    email: 'harpreet@apllubes.in',
    phone: '+91 98111 35042',
    region: 'Punjab',
  });
  assert.equal(spRes.status, 201);
  const spId = spRes.json().salesperson.id;

  const patchRes = await request('PATCH', `/api/enquiries/${createdId}`, {
    assignedSalespersonId: spId,
    enquiryStatus: 'Visit Planned',
    tentativeVisitDate: '2027-02-08',
    newFollowUpNote: 'Assigned to Harpreet; scheduled Ludhiana visit.',
  });
  assert.equal(patchRes.status, 200);
  const { enquiry } = patchRes.json();
  assert.equal(enquiry.assignedSalesperson, 'Harpreet Singh Gill');
  assert.equal(enquiry.followUpHistory.length, 2);

  const dashRes = await request('GET', '/api/dashboard');
  assert.equal(dashRes.status, 200);
  const dash = dashRes.json();
  assert.equal(dash.cards.totalEnquiries, 1);
  assert.equal(dash.cards.pendingAssignment, 0);
  assert.ok(dash.byCategory.length > 0);
  assert.ok(dash.byRegion.length > 0);

  const catRes = await request('POST', '/api/master/categories', {
    name: 'Quenching Polymers',
    description: 'Polymer quenchants for induction hardening',
  });
  assert.equal(catRes.status, 201);
  const { category } = catRes.json();
  assert.equal(category.active, true);

  // Edit category name & description, and block duplicate rename
  const catPatch = await request('PATCH', `/api/master/categories/${category.id}`, {
    name: 'Synthetic Quench Polymers',
    description: 'Updated polymer quenchants',
  });
  assert.equal(catPatch.status, 200);
  assert.equal(catPatch.json().category.name, 'Synthetic Quench Polymers');
  assert.equal(catPatch.json().category.description, 'Updated polymer quenchants');

  const catDupPatch = await request('PATCH', `/api/master/categories/${category.id}`, {
    name: 'Industrial Lubricants',
  });
  assert.equal(catDupPatch.status, 409);

  // Remove category and confirm cleanup
  const catDel = await request('DELETE', `/api/master/categories/${category.id}`);
  assert.equal(catDel.status, 200);
  assert.equal(catDel.json().deletedId, category.id);
  const catCsv = await request('GET', '/api/export/csv?table=PRODUCT_CATEGORIES');
  assert.equal(catCsv.text.includes('Synthetic Quench Polymers'), false);
}));

test('persists cardVerified flag, syncs enquiries by field columns to Google Sheet, and removes enquiries', async () => {
  const sheetCalls = [];
  const mockFetch = async (url, opts) => {
    sheetCalls.push({ url, body: JSON.parse(opts.body) });
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ ok: true, message: 'Synced to sheet' });
      },
    };
  };

  await withTempApp(async ({ request }) => {
    const cfgRes = await request('POST', '/api/sheets/config', {
      webhookUrl: 'https://script.google.com/macros/s/demo-deployment/exec',
      test: true,
    });
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.json().connectionTest.synced, true);
    assert.equal(sheetCalls[0].body.action, 'ping');

    const spRes = await request('POST', '/api/master/sales-team', {
      name: 'Rajesh Kulkarni',
      email: 'rajesh@apllubes.in',
      phone: '+91 98220 44110',
      region: 'Maharashtra',
    });
    assert.equal(spRes.status, 201);
    const spId = spRes.json().salesperson.id;

    const createRes = await request('POST', '/api/enquiries', {
      enquiryDate: '2027-01-23',
      companyName: 'Bharat Precision Gears Pvt. Ltd.',
      contactPerson: 'Suresh Deshmukh',
      designation: 'VP Manufacturing',
      mobile: '+91 98231 55420',
      email: 's.deshmukh@bharatgears.in',
      location: 'MIDC Chakan, Pune, Maharashtra 410501',
      website: 'www.bharatgears.in',
      cardVerified: true,
      productCategories: ['Metalworking Fluids', 'Heat Treatment Oils'],
      enquiryRemarks: 'Needs semi-synthetic coolant trial.',
      visitPriority: 'HIGH',
      tentativeVisitDate: '2027-02-05',
      assignedSalespersonId: spId,
    });
    assert.equal(createRes.status, 201);
    const { enquiry, googleSheetsSync } = createRes.json();
    assert.equal(googleSheetsSync.synced, true);

    const upsertCall = sheetCalls.find((c) => c.body.action === 'upsertEnquiry');
    assert.ok(upsertCall);
    assert.equal(upsertCall.body.row['Enquiry ID'], enquiry.enquiryId);
    assert.equal(upsertCall.body.row['Expo Name'], 'IMTEX-2027');
    assert.equal(upsertCall.body.row['Company Name'], 'Bharat Precision Gears Pvt. Ltd.');
    assert.equal(upsertCall.body.row['Contact Person'], 'Suresh Deshmukh');
    assert.equal(upsertCall.body.row['Mobile'], '+91 98231 55420');
    assert.equal(upsertCall.body.row['Product Categories'], 'Metalworking Fluids; Heat Treatment Oils');
    assert.equal(upsertCall.body.row['Assigned Salesperson ID'], 'SP-01');
    assert.equal(upsertCall.body.row['Assigned Salesperson'], 'Rajesh Kulkarni');
    assert.match(upsertCall.body.row['Follow-up History'], /SP-01|Rajesh Kulkarni/);
    assert.equal(upsertCall.body.row['Card Verified'], 'TRUE');
    assert.equal(upsertCall.body.categoryLinks.length, 2);

    const patchRes = await request('PATCH', `/api/enquiries/${enquiry.enquiryId}`, {
      enquiryStatus: 'Completed',
      newFollowUpNote: 'PO closed',
    });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.json().googleSheetsSync.synced, true);

    const syncAllRes = await request('POST', '/api/sheets/sync-all', {});
    assert.equal(syncAllRes.status, 200);
    const syncAllCall = sheetCalls.find((c) => c.body.action === 'syncAll');
    assert.ok(syncAllCall);
    const syncedRow = syncAllCall.body.enquiries[0].row;
    for (const requiredCol of [
      'Enquiry ID',
      'Expo Name',
      'Enquiry Date',
      'Company Name',
      'Contact Person',
      'Designation',
      'Mobile',
      'Email',
      'Location',
      'State / Region',
      'Visit Priority',
      'Tentative Visit Date',
      'Assigned Salesperson ID',
      'Assigned Salesperson',
      'Enquiry Status',
      'Follow-up Remarks',
      'Created At',
      'Updated At',
    ]) {
      assert.equal(requiredCol in syncedRow, true, `Missing column ${requiredCol}`);
      assert.notEqual(String(syncedRow[requiredCol]).trim(), '', `Empty value for ${requiredCol}`);
    }

    const delRes = await request('DELETE', `/api/enquiries/${enquiry.enquiryId}`);
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json().deletedId, enquiry.enquiryId);
    assert.equal(delRes.json().googleSheetsSync.synced, true);
    assert.ok(sheetCalls.some((c) => c.body.action === 'deleteEnquiry'));

    const getDeleted = await request('GET', `/api/enquiries/${enquiry.enquiryId}`);
    assert.equal(getDeleted.status, 404);

    const csvRes = await request('GET', '/api/export/csv?table=ENQUIRY_CATEGORIES');
    assert.equal(csvRes.status, 200);
    assert.equal(csvRes.text.includes(enquiry.enquiryId), false);

    const delMissing = await request('DELETE', '/api/enquiries/APL-2027-9999');
    assert.equal(delMissing.status, 404);
  }, { sheetsFetch: mockFetch })();
});

test('flags HTML login response from Apps Script as failed sync instead of false success', async () => {
  const htmlFetch = async () => ({
    ok: true,
    status: 200,
    async text() {
      return '<!doctype html><html><body>Google Sign In</body></html>';
    },
  });

  await withTempApp(async ({ request }) => {
    const cfgRes = await request('POST', '/api/sheets/config', {
      webhookUrl: 'https://script.google.com/macros/s/private-script/exec',
      test: true,
    });
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.json().connectionTest.synced, false);
    assert.match(cfgRes.json().connectionTest.message, /HTML page/i);
  }, { sheetsFetch: htmlFetch })();
});

test('SALES_TEAM starts empty and supports New, Update, and Delete with CSV & Sheet sync', async () => {
  const sheetCalls = [];
  const mockFetch = async (url, opts) => {
    sheetCalls.push(JSON.parse(opts.body));
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ ok: true, message: 'OK' });
      },
    };
  };

  await withTempApp(async ({ request }) => {
    const bootRes = await request('GET', '/api/bootstrap');
    assert.equal(bootRes.status, 200);
    assert.equal(bootRes.json().salesTeam.length, 0);

    await request('POST', '/api/sheets/config', {
      webhookUrl: 'https://script.google.com/macros/s/demo/exec',
      test: false,
    });

    const add1 = await request('POST', '/api/master/sales-team', {
      name: 'Kavita Rao',
      email: 'kavita@apl.in',
      phone: '+91 98450 11111',
      region: 'Karnataka',
    });
    assert.equal(add1.status, 201);
    assert.equal(add1.json().salesperson.id, 'SP-01');

    const add2 = await request('POST', '/api/master/sales-team', {
      name: 'Manish Verma',
      email: 'manish@apl.in',
      phone: '+91 98110 22222',
      region: 'Delhi NCR',
    });
    assert.equal(add2.status, 201);
    assert.equal(add2.json().salesperson.id, 'SP-02');

    const upd = await request('PATCH', '/api/master/sales-team/SP-01', {
      name: 'Kavita R. Rao',
      region: 'Bengaluru / Mysuru',
      active: false,
    });
    assert.equal(upd.status, 200);
    assert.equal(upd.json().salesperson.name, 'Kavita R. Rao');
    assert.equal(upd.json().salesperson.active, false);

    const del = await request('DELETE', '/api/master/sales-team/SP-01');
    assert.equal(del.status, 200);
    assert.equal(del.json().deletedId, 'SP-01');

    // Adding after delete should generate SP-03 (never collide with SP-02)
    const add3 = await request('POST', '/api/master/sales-team', {
      name: 'Deepak Nair',
      region: 'Kerala',
    });
    assert.equal(add3.status, 201);
    assert.equal(add3.json().salesperson.id, 'SP-03');

    const csvRes = await request('GET', '/api/export/csv?table=SALES_TEAM');
    assert.equal(csvRes.status, 200);
    assert.equal(csvRes.text.includes('Kavita'), false);
    assert.match(csvRes.text, /SP-02,Manish Verma/);
    assert.match(csvRes.text, /SP-03,Deepak Nair/);
    assert.ok(sheetCalls.some((c) => c.action === 'syncSalesTeam'));
  }, { sheetsFetch: mockFetch })();
});

test('runs real raster PNG OCR through Windows OCR + Card NLP Analyzer', withTempApp(async ({ request }) => {
  const { execFileSync } = require('node:child_process');
  const tmpPng = path.join(os.tmpdir(), `apl-card-ocr-test-${Date.now()}.png`);
  try {
    const psScript = `
      Add-Type -AssemblyName System.Drawing
      $bmp = New-Object System.Drawing.Bitmap(900, 500)
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.Clear([System.Drawing.Color]::White)
      $fTitle = New-Object System.Drawing.Font("Arial", 22, [System.Drawing.FontStyle]::Bold)
      $fBody = New-Object System.Drawing.Font("Arial", 16)
      $b = [System.Drawing.Brushes]::Black
      $g.DrawString("KAVERI FORGE INDUSTRIES PVT LTD", $fTitle, $b, 40, 50)
      $g.DrawString("Arjun Kulkarni", $fTitle, $b, 40, 140)
      $g.DrawString("General Manager - Maintenance", $fBody, $b, 40, 190)
      $g.DrawString("Mob: +91 98220 55112", $fBody, $b, 40, 260)
      $g.DrawString("Email: arjun@kaveriforge.in", $fBody, $b, 40, 300)
      $g.DrawString("Plot C-12, MIDC Chakan, Pune 410501", $fBody, $b, 40, 350)
      $bmp.Save("${tmpPng.replace(/\\/g, '\\\\')}", [System.Drawing.Imaging.ImageFormat]::Png)
      $g.Dispose(); $bmp.Dispose()
    `;
    execFileSync('powershell', ['-NoProfile', '-Command', psScript], { timeout: 15000 });
    const pngBase64 = fs.readFileSync(tmpPng).toString('base64');
    const res = await request('POST', '/api/extract-card', {
      frontCardImage: `data:image/png;base64,${pngBase64}`,
    });
    assert.equal(res.status, 200, res.text);
    const data = res.json();
    assert.match(data.extracted.companyName, /KAVERI FORGE/i);
    assert.match(data.extracted.contactPerson, /Arjun Kulkarni/i);
    assert.match(data.extracted.mobile, /98220/);
    assert.equal(data.extracted.email, 'arjun@kaveriforge.in');
    assert.equal(data.extracted.stateRegion, 'Maharashtra');
    assert.ok(data.ocrLines.length >= 4);
  } finally {
    fs.rmSync(tmpPng, { force: true });
  }
}));

test('handles Vercel rewritten URLs, pre-parsed req.body, and client-OCR input', async () => {
  const vercelHandler = require('../api/index');
  const runVercel = async (method, url, bodyObj, headers = {}) => {
    let status = 0;
    let body = '';
    let resHeaders = {};
    const mockReq = {
      method,
      url,
      headers: { host: 'apl-expo-ai.vercel.app', ...headers },
      body: bodyObj,
    };
    const mockRes = {
      writeHead(code, hdrs = {}) {
        status = code;
        resHeaders = hdrs;
      },
      end(chunk) {
        body += chunk ? chunk.toString() : '';
      },
    };
    await vercelHandler(mockReq, mockRes);
    return { status, headers: resHeaders, text: body, json: () => JSON.parse(body) };
  };

  // Unauthenticated Vercel API call is blocked
  const unauthRes = await runVercel('POST', '/api/index.js?__path=/api/extract-card', {
    clientOcrText: 'TEST',
  });
  assert.equal(unauthRes.status, 401);

  const loginRes = await runVercel('POST', '/api/index.js?__path=/api/auth/login', {
    username: 'admin',
    passcode: 'apl2027',
  });
  assert.equal(loginRes.status, 200);
  const cookie = String(loginRes.headers['Set-Cookie']).split(';')[0];

  const res = await runVercel(
    'POST',
    '/api/index.js?__path=/api/extract-card',
    {
      clientOcrText:
        'SIGMA PRECISION TOOLS PVT LTD\nNeha Deshpande\nProcurement Manager\nM: +91 98230 11223\nE: neha@sigmatools.in\nMIDC Waluj, Aurangabad 431136',
    },
    { cookie }
  );
  assert.equal(res.status, 200);
  const parsed = res.json();
  assert.equal(parsed.extractionSource, 'browser-ocr-nlp');
  assert.equal(parsed.extracted.companyName, 'SIGMA PRECISION TOOLS PVT LTD');
  assert.equal(parsed.extracted.contactPerson, 'Neha Deshpande');
  assert.equal(parsed.extracted.stateRegion, 'Maharashtra');
});

test('avoids data redundancy via normalized storage, image deduplication, and duplicate blocking/merging', withTempApp(async ({ request, tempDir }) => {
  const sp1 = await request('POST', '/api/master/sales-team', {
    name: 'Ananya Kulkarni',
    email: 'ananya@apllubes.in',
    phone: '+91 98220 12345',
    region: 'Maharashtra',
  });
  assert.equal(sp1.status, 201);
  const spId = sp1.json().salesperson.id;

  // Duplicate salesperson by email or phone must be blocked
  const dupSpEmail = await request('POST', '/api/master/sales-team', {
    name: 'Another Name',
    email: 'ANANYA@apllubes.in',
    phone: '+91 99999 88888',
    region: 'Gujarat',
  });
  assert.equal(dupSpEmail.status, 409);

  const dupSpPhone = await request('POST', '/api/master/sales-team', {
    name: 'Another Name',
    email: 'other@apllubes.in',
    phone: '9822012345',
    region: 'Gujarat',
  });
  assert.equal(dupSpPhone.status, 409);

  const sharedCardImg =
    'data:image/svg+xml;base64,' +
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="60"></svg>').toString('base64');

  const create1 = await request('POST', '/api/enquiries', {
    enquiryDate: '2027-01-22',
    companyName: 'Orion CNC Works',
    contactPerson: 'Vikram Rao',
    mobile: '+91 98450 55555',
    email: 'vikram@orioncnc.in',
    frontCardImage: sharedCardImg,
    productCategories: ['Industrial Lubricants'],
    visitPriority: 'MEDIUM',
    assignedSalespersonId: spId,
  });
  assert.equal(create1.status, 201);
  const enq1Id = create1.json().enquiry.enquiryId;

  // Duplicate enquiry with same mobile/email is blocked by default (409)
  const dupEnq = await request('POST', '/api/enquiries', {
    enquiryDate: '2027-01-23',
    companyName: 'Orion CNC Works',
    contactPerson: 'Vikram Rao',
    mobile: '9845055555',
    email: 'vikram@orioncnc.in',
    productCategories: ['Metalworking Fluids'],
    visitPriority: 'HIGH',
  });
  assert.equal(dupEnq.status, 409);
  assert.equal(dupEnq.json().code, 'DUPLICATE_ENQUIRY');

  // Merge updates existing enquiry without creating a second record
  const mergeRes = await request('POST', '/api/enquiries', {
    enquiryDate: '2027-01-23',
    companyName: 'Orion CNC Works',
    contactPerson: 'Vikram Rao',
    mobile: '9845055555',
    email: 'vikram@orioncnc.in',
    productCategories: ['Metalworking Fluids'],
    visitPriority: 'HIGH',
    followUpRemarks: 'Second booth visit requesting coolant quote',
    duplicateAction: 'merge',
  });
  assert.equal(mergeRes.status, 200);
  assert.equal(mergeRes.json().merged, true);
  assert.equal(mergeRes.json().enquiry.enquiryId, enq1Id);
  assert.equal(mergeRes.json().enquiry.visitPriority, 'HIGH');
  assert.deepEqual(
    mergeRes.json().enquiry.productCategories,
    ['Industrial Lubricants', 'Metalworking Fluids']
  );

  // Second distinct enquiry reusing the exact same image shares the deduplicated blob in db.json
  const create2 = await request('POST', '/api/enquiries', {
    enquiryDate: '2027-01-24',
    companyName: 'Delta Auto Gears',
    contactPerson: 'Meera Nair',
    mobile: '+91 98450 66666',
    email: 'meera@deltaauto.in',
    frontCardImage: sharedCardImg,
    productCategories: ['Automotive Lubricants'],
    visitPriority: 'LOW',
    assignedSalespersonId: spId,
  });
  assert.equal(create2.status, 201);
  const enq2Id = create2.json().enquiry.enquiryId;

  const rawDb = JSON.parse(fs.readFileSync(path.join(tempDir, 'db.json'), 'utf8'));
  assert.equal(rawDb.enquiries.length, 2);
  assert.equal(Object.keys(rawDb.cardImages).length, 1, 'Identical image should be stored only once');
  assert.equal('expos' in rawDb, false, 'Redundant expos array should not be stored');
  for (const rawEnq of rawDb.enquiries) {
    assert.equal('assignedSalesperson' in rawEnq, false, 'Redundant salesperson name should not be stored');
    assert.equal('productCategories' in rawEnq, false, 'Redundant category strings should not be stored');
    assert.equal('frontCardImage' in rawEnq, false, 'Inline base64 image should not be duplicated in enquiry');
    assert.ok(Array.isArray(rawEnq.productCategoryIds) && rawEnq.productCategoryIds.length > 0);
    assert.ok(rawEnq.frontCardImageId);
  }

  // Updating salesperson name reflects dynamically without stale stored names
  await request('PATCH', `/api/master/sales-team/${spId}`, { name: 'Ananya K. Kulkarni' });
  const fetched = (await request('GET', `/api/enquiries/${enq1Id}`)).json().enquiry;
  assert.equal(fetched.assignedSalesperson, 'Ananya K. Kulkarni');

  // Deleting both enquiries garbage-collects unreferenced cardImages
  await request('DELETE', `/api/enquiries/${enq1Id}`);
  await request('DELETE', `/api/enquiries/${enq2Id}`);
  const afterDeleteDb = JSON.parse(fs.readFileSync(path.join(tempDir, 'db.json'), 'utf8'));
  assert.equal(Object.keys(afterDeleteDb.cardImages).length, 0);
}));

test('reads dark-background visiting card via multi-pass inverted high-contrast OCR', withTempApp(async ({ request }) => {
  const { execFileSync } = require('node:child_process');
  const tmpPng = path.join(os.tmpdir(), `apl-dark-card-test-${Date.now()}.png`);
  try {
    const psScript = `
      Add-Type -AssemblyName System.Drawing
      $bmp = New-Object System.Drawing.Bitmap(900, 500)
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.Clear([System.Drawing.Color]::FromArgb(15, 41, 66))
      $fTitle = New-Object System.Drawing.Font("Arial", 22, [System.Drawing.FontStyle]::Bold)
      $fBody = New-Object System.Drawing.Font("Arial", 16)
      $w = [System.Drawing.Brushes]::White
      $g.DrawString("APEX LUBRICANTS INDIA LTD", $fTitle, $w, 40, 50)
      $g.DrawString("Rajeshwari Menon", $fTitle, $w, 40, 140)
      $g.DrawString("Head of Procurement", $fBody, $w, 40, 190)
      $g.DrawString("M: +91 98450 77889", $fBody, $w, 40, 260)
      $g.DrawString("E: r.menon@apexlubes.in", $fBody, $w, 40, 300)
      $g.DrawString("Peenya Phase II, Bengaluru 560058", $fBody, $w, 40, 350)
      $bmp.Save("${tmpPng.replace(/\\/g, '\\\\')}", [System.Drawing.Imaging.ImageFormat]::Png)
      $g.Dispose(); $bmp.Dispose()
    `;
    execFileSync('powershell', ['-NoProfile', '-Command', psScript], { timeout: 15000 });
    const pngBase64 = fs.readFileSync(tmpPng).toString('base64');
    const res = await request('POST', '/api/extract-card', {
      frontCardImage: `data:image/png;base64,${pngBase64}`,
    });
    assert.equal(res.status, 200, res.text);
    const data = res.json();
    assert.match(data.extracted.companyName, /APEX LUBRICANTS/i);
    assert.match(data.extracted.contactPerson, /Rajeshwari Menon/i);
    assert.match(data.extracted.mobile, /98450/);
    assert.equal(data.extracted.stateRegion, 'Karnataka');
  } finally {
    fs.rmSync(tmpPng, { force: true });
  }
}));
