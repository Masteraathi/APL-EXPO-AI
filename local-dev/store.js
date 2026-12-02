const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  ENQUIRY_STATUSES,
  VISIT_PRIORITIES,
  DEFAULT_CATEGORIES,
  DEFAULT_SALES_TEAM,
  FIXED_EXPO_NAME,
  SEED_ENQUIRIES,
  AUTH_USERNAME,
  AUTH_PASSCODE,
  AUTH_SECRET,
} = require('./config');
const { hashPasscode, verifyPasscode } = require('./authService');

const PRIORITY_RANK = { HIGH: 3, MEDIUM: 2, LOW: 1 };

function csvEscape(value) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

function toCsv(headers, rows) {
  const headerLine = headers.map(csvEscape).join(',');
  const lines = rows.map((row) => headers.map((h) => csvEscape(row[h])).join(','));
  return [headerLine, ...lines].join('\r\n') + '\r\n';
}

function normalizePhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length >= 10) return digits.slice(-10);
  return digits;
}

function normalizeText(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function isValidEmail(email) {
  if (!email) return true;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email).trim());
}

function isValidMobile(mobile) {
  if (!mobile) return false;
  const digits = String(mobile).replace(/\D/g, '');
  return digits.length >= 8 && digits.length <= 15;
}

function createDefaultAuthRecord() {
  const { salt, hash } = hashPasscode(AUTH_PASSCODE);
  const isDefault = !process.env.AUTH_PASSCODE && AUTH_PASSCODE === 'apl2027';
  return {
    username: String(AUTH_USERNAME || 'admin').trim() || 'admin',
    salt,
    passcodeHash: hash,
    version: 1,
    isDefault,
    sessionSecret: AUTH_SECRET || crypto.randomBytes(32).toString('hex'),
    updatedAt: new Date().toISOString(),
  };
}

function hashImageDataUrl(dataUrl) {
  return (
    'img_' +
    crypto
      .createHash('sha256')
      .update(String(dataUrl))
      .digest('hex')
      .slice(0, 16)
  );
}

class ExpoStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.dbPath = path.join(dataDir, 'db.json');
    this.ensureInitialized();
  }

  ensureInitialized() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    if (!fs.existsSync(this.dbPath)) {
      const initial = {
        categories: JSON.parse(JSON.stringify(DEFAULT_CATEGORIES)),
        salesTeam: JSON.parse(JSON.stringify(DEFAULT_SALES_TEAM)),
        cardImages: {},
        enquiries: JSON.parse(JSON.stringify(SEED_ENQUIRIES)),
        auth: createDefaultAuthRecord(),
        settings: {
          sheetsWebhookUrl: '',
        },
      };
      this.writeState(initial);
    } else {
      const raw = this.readRawState();
      let dirty = false;
      if (!raw.auth || !raw.auth.passcodeHash || !raw.auth.sessionSecret) {
        raw.auth = createDefaultAuthRecord();
        dirty = true;
      }
      if (!raw.cardImages || typeof raw.cardImages !== 'object') {
        raw.cardImages = {};
        dirty = true;
      }
      if (raw.expos !== undefined) {
        dirty = true;
      }
      if (dirty) {
        this.writeState(this.hydrateState(raw));
      } else {
        this.syncCsvFiles(this.hydrateState(raw));
      }
    }
  }

  readRawState() {
    const raw = fs.readFileSync(this.dbPath, 'utf8');
    return JSON.parse(raw);
  }

  hydrateEnquiry(enq, rawState) {
    const categoriesById = new Map((rawState.categories || []).map((c) => [c.id, c]));
    const categoriesByName = new Map(
      (rawState.categories || []).map((c) => [c.name.toLowerCase(), c])
    );
    const salesById = new Map((rawState.salesTeam || []).map((s) => [s.id, s]));
    const cardImages = rawState.cardImages || {};

    let productCategoryIds = [];
    let productCategories = [];
    if (Array.isArray(enq.productCategoryIds) && enq.productCategoryIds.length > 0) {
      productCategoryIds = [...new Set(enq.productCategoryIds)];
      productCategories = productCategoryIds
        .map((id) => categoriesById.get(id)?.name || id)
        .filter(Boolean);
    } else if (Array.isArray(enq.productCategories)) {
      productCategories = [...new Set(enq.productCategories)];
      productCategoryIds = productCategories
        .map((name) => categoriesByName.get(String(name).toLowerCase())?.id)
        .filter(Boolean);
    }

    const assignedSalespersonId = enq.assignedSalespersonId || '';
    const sp = assignedSalespersonId ? salesById.get(assignedSalespersonId) : null;
    const assignedSalesperson = sp ? sp.name : enq.assignedSalesperson || '';

    const frontCardImage = enq.frontCardImageId
      ? cardImages[enq.frontCardImageId] || ''
      : enq.frontCardImage || '';
    const backCardImage = enq.backCardImageId
      ? cardImages[enq.backCardImageId] || ''
      : enq.backCardImage || '';

    const hydrated = {
      ...enq,
      expoName: enq.expoName || FIXED_EXPO_NAME,
      frontCardImage,
      backCardImage,
      productCategoryIds,
      productCategories,
      assignedSalespersonId,
      assignedSalesperson,
    };
    delete hydrated.frontCardImageId;
    delete hydrated.backCardImageId;
    return hydrated;
  }

  hydrateState(raw) {
    return {
      categories: raw.categories || [],
      salesTeam: raw.salesTeam || [],
      cardImages: raw.cardImages || {},
      enquiries: (raw.enquiries || []).map((e) => this.hydrateEnquiry(e, raw)),
      auth: raw.auth || createDefaultAuthRecord(),
      settings: raw.settings || { sheetsWebhookUrl: '' },
    };
  }

  normalizeStateForStorage(state) {
    const categories = state.categories || [];
    const categoriesByName = new Map(categories.map((c) => [c.name.toLowerCase(), c]));
    const existingImages = { ...(state.cardImages || {}) };
    const nextCardImages = {};

    const storeImage = (dataUrl) => {
      const clean = String(dataUrl || '').trim();
      if (!clean) return '';
      const id = hashImageDataUrl(clean);
      nextCardImages[id] = clean;
      return id;
    };

    const normalizedEnquiries = (state.enquiries || []).map((enq) => {
      const frontRaw = enq.frontCardImage || (enq.frontCardImageId ? existingImages[enq.frontCardImageId] : '');
      const backRaw = enq.backCardImage || (enq.backCardImageId ? existingImages[enq.backCardImageId] : '');
      const frontCardImageId = storeImage(frontRaw);
      const backCardImageId = storeImage(backRaw);

      let productCategoryIds = [];
      if (Array.isArray(enq.productCategoryIds) && enq.productCategoryIds.length > 0) {
        productCategoryIds = [...new Set(enq.productCategoryIds)];
      } else if (Array.isArray(enq.productCategories)) {
        productCategoryIds = [
          ...new Set(
            enq.productCategories
              .map((name) => categoriesByName.get(String(name).toLowerCase())?.id)
              .filter(Boolean)
          ),
        ];
      }

      const record = {
        enquiryId: enq.enquiryId,
        expoName: enq.expoName || FIXED_EXPO_NAME,
        enquiryDate: enq.enquiryDate,
        ...(frontCardImageId ? { frontCardImageId } : {}),
        ...(backCardImageId ? { backCardImageId } : {}),
        companyName: enq.companyName,
        contactPerson: enq.contactPerson,
        designation: enq.designation || '',
        mobile: enq.mobile,
        email: enq.email || '',
        location: enq.location || '',
        stateRegion: enq.stateRegion || '',
        website: enq.website || '',
        mobileVerified: Boolean(enq.mobileVerified),
        emailVerified: Boolean(enq.emailVerified),
        cardVerified: Boolean(enq.cardVerified),
        productCategoryIds,
        enquiryRemarks: enq.enquiryRemarks || '',
        visitPriority: enq.visitPriority,
        tentativeVisitDate: enq.tentativeVisitDate || '',
        assignedSalespersonId: enq.assignedSalespersonId || '',
        enquiryStatus: enq.enquiryStatus,
        followUpRemarks: enq.followUpRemarks || '',
        followUpHistory: Array.isArray(enq.followUpHistory) ? enq.followUpHistory : [],
        createdAt: enq.createdAt,
        updatedAt: enq.updatedAt,
      };
      return record;
    });

    return {
      categories,
      salesTeam: state.salesTeam || [],
      cardImages: nextCardImages,
      enquiries: normalizedEnquiries,
      auth: state.auth || createDefaultAuthRecord(),
      settings: state.settings || { sheetsWebhookUrl: '' },
    };
  }

  readState() {
    const raw = this.readRawState();
    return this.hydrateState(raw);
  }

  writeState(state) {
    const normalized = this.normalizeStateForStorage(state);
    fs.writeFileSync(this.dbPath, JSON.stringify(normalized, null, 2), 'utf8');
    this.syncCsvFiles(this.hydrateState(normalized));
  }

  getAuthInfo() {
    const raw = this.readRawState();
    const auth = raw.auth || createDefaultAuthRecord();
    return {
      username: auth.username,
      version: Number(auth.version || 1),
      isDefaultPasscode: Boolean(auth.isDefault),
      sessionSecret: AUTH_SECRET || auth.sessionSecret,
    };
  }

  verifyLogin(username, passcode) {
    const raw = this.readRawState();
    const auth = raw.auth || createDefaultAuthRecord();
    const cleanUser = normalizeText(username);
    const expectedUser = normalizeText(auth.username);
    if (!cleanUser || cleanUser !== expectedUser || !verifyPasscode(passcode, auth.salt, auth.passcodeHash)) {
      const err = new Error('Invalid username or passcode.');
      err.statusCode = 401;
      throw err;
    }
    return {
      username: auth.username,
      version: Number(auth.version || 1),
      isDefaultPasscode: Boolean(auth.isDefault),
    };
  }

  changePasscode({ currentPasscode, newPasscode, newUsername }) {
    const state = this.readState();
    const auth = state.auth || createDefaultAuthRecord();
    if (!verifyPasscode(currentPasscode, auth.salt, auth.passcodeHash)) {
      const err = new Error('Current passcode is incorrect.');
      err.statusCode = 401;
      throw err;
    }
    const cleanNewPasscode = String(newPasscode || '');
    if (cleanNewPasscode.length < 6) {
      const err = new Error('New passcode must be at least 6 characters long.');
      err.statusCode = 400;
      throw err;
    }
    const cleanUsername =
      newUsername !== undefined && String(newUsername).trim()
        ? String(newUsername).trim()
        : auth.username;
    if (cleanUsername.length < 2) {
      const err = new Error('Username must be at least 2 characters long.');
      err.statusCode = 400;
      throw err;
    }
    const { salt, hash } = hashPasscode(cleanNewPasscode);
    state.auth = {
      ...auth,
      username: cleanUsername,
      salt,
      passcodeHash: hash,
      version: Number(auth.version || 1) + 1,
      isDefault: false,
      updatedAt: new Date().toISOString(),
    };
    this.writeState(state);
    return {
      username: state.auth.username,
      version: state.auth.version,
      isDefaultPasscode: false,
    };
  }

  getSheetsWebhookUrl() {
    if (process.env.GOOGLE_SHEETS_WEBHOOK_URL) {
      return process.env.GOOGLE_SHEETS_WEBHOOK_URL.trim();
    }
    const state = this.readState();
    return String(state.settings?.sheetsWebhookUrl || '').trim();
  }

  setSheetsWebhookUrl(url) {
    const clean = String(url || '').trim();
    if (clean && !/^https:\/\/script\.google\.com\//i.test(clean) && !/^https?:\/\//i.test(clean)) {
      const err = new Error('Please enter a valid https:// Google Apps Script Web App URL.');
      err.statusCode = 400;
      throw err;
    }
    const state = this.readState();
    state.settings = { ...(state.settings || {}), sheetsWebhookUrl: clean };
    this.writeState(state);
    return clean;
  }

  buildEnquiryCategoriesLinkTable(state) {
    const categoryById = new Map(state.categories.map((c) => [c.id, c]));
    const categoryByName = new Map(
      state.categories.map((c) => [c.name.toLowerCase(), c])
    );
    const links = [];
    for (const enq of state.enquiries) {
      const cats = Array.isArray(enq.productCategories) ? enq.productCategories : [];
      for (const catName of cats) {
        const master = categoryByName.get(String(catName).toLowerCase()) || categoryById.get(catName);
        links.push({
          'Link ID': `${enq.enquiryId}__${master ? master.id : catName.replace(/\s+/g, '_').toUpperCase()}`,
          'Enquiry ID': enq.enquiryId,
          'Category ID': master ? master.id : '',
          'Category Name': master ? master.name : catName,
          'Expo Name': enq.expoName,
          'Enquiry Date': enq.enquiryDate,
          'Visit Priority': enq.visitPriority,
        });
      }
    }
    return links;
  }

  syncCsvFiles(state) {
    const enquiryHeaders = [
      'Enquiry ID',
      'Expo Name',
      'Enquiry Date',
      'Business Card Image',
      'Back Card Image',
      'Company Name',
      'Contact Person',
      'Designation',
      'Mobile',
      'Email',
      'Location',
      'State / Region',
      'Website',
      'Product Categories',
      'Enquiry Remarks',
      'Visit Priority',
      'Tentative Visit Date',
      'Assigned Salesperson ID',
      'Assigned Salesperson',
      'Enquiry Status',
      'Follow-up Remarks',
      'Follow-up History',
      'Card Verified',
      'Created At',
      'Updated At',
    ];
    const enquiryRows = state.enquiries.map((e) => ({
      'Enquiry ID': e.enquiryId,
      'Expo Name': e.expoName,
      'Enquiry Date': e.enquiryDate,
      'Business Card Image': e.frontCardImage ? `[Stored Image: ${e.enquiryId}-front]` : '',
      'Back Card Image': e.backCardImage ? `[Stored Image: ${e.enquiryId}-back]` : '',
      'Company Name': e.companyName,
      'Contact Person': e.contactPerson,
      'Designation': e.designation,
      'Mobile': e.mobile,
      'Email': e.email,
      'Location': e.location,
      'State / Region': e.stateRegion || '',
      'Website': e.website || '',
      'Product Categories': (e.productCategories || []).join('; '),
      'Enquiry Remarks': e.enquiryRemarks,
      'Visit Priority': e.visitPriority,
      'Tentative Visit Date': e.tentativeVisitDate || '',
      'Assigned Salesperson ID': e.assignedSalespersonId || '',
      'Assigned Salesperson': e.assignedSalesperson || '',
      'Enquiry Status': e.enquiryStatus,
      'Follow-up Remarks': e.followUpRemarks || '',
      'Follow-up History': Array.isArray(e.followUpHistory)
        ? e.followUpHistory.map((h) => `[${h.timestamp}] (${h.actor} · ${h.status}) ${h.note}`).join(' | ')
        : '',
      'Card Verified': e.cardVerified ? 'TRUE' : 'FALSE',
      'Created At': e.createdAt || '',
      'Updated At': e.updatedAt || '',
    }));
    fs.writeFileSync(
      path.join(this.dataDir, 'EXPO_ENQUIRIES.csv'),
      toCsv(enquiryHeaders, enquiryRows),
      'utf8'
    );

    const categoryHeaders = ['Category ID', 'Category Name', 'Description', 'Active'];
    const categoryRows = state.categories.map((c) => ({
      'Category ID': c.id,
      'Category Name': c.name,
      'Description': c.description || '',
      'Active': c.active ? 'TRUE' : 'FALSE',
    }));
    fs.writeFileSync(
      path.join(this.dataDir, 'PRODUCT_CATEGORIES.csv'),
      toCsv(categoryHeaders, categoryRows),
      'utf8'
    );

    const salesHeaders = ['Salesperson ID', 'Name', 'Email', 'Phone', 'Region', 'Active'];
    const salesRows = state.salesTeam.map((s) => ({
      'Salesperson ID': s.id,
      'Name': s.name,
      'Email': s.email,
      'Phone': s.phone,
      'Region': s.region,
      'Active': s.active ? 'TRUE' : 'FALSE',
    }));
    fs.writeFileSync(
      path.join(this.dataDir, 'SALES_TEAM.csv'),
      toCsv(salesHeaders, salesRows),
      'utf8'
    );

    const linkHeaders = [
      'Link ID',
      'Enquiry ID',
      'Category ID',
      'Category Name',
      'Expo Name',
      'Enquiry Date',
      'Visit Priority',
    ];
    const linkRows = this.buildEnquiryCategoriesLinkTable(state);
    fs.writeFileSync(
      path.join(this.dataDir, 'ENQUIRY_CATEGORIES.csv'),
      toCsv(linkHeaders, linkRows),
      'utf8'
    );
  }

  getBootstrap() {
    const state = this.readState();
    return {
      categories: state.categories,
      salesTeam: state.salesTeam,
      fixedExpoName: FIXED_EXPO_NAME,
      expos: [FIXED_EXPO_NAME],
      statuses: ENQUIRY_STATUSES,
      priorities: VISIT_PRIORITIES,
    };
  }

  generateEnquiryId(state, enquiryDate) {
    const year =
      enquiryDate && /^\d{4}/.test(enquiryDate)
        ? enquiryDate.slice(0, 4)
        : String(new Date().getFullYear());
    const prefix = `APL-${year}-`;
    let maxSeq = 0;
    for (const enq of state.enquiries) {
      if (enq.enquiryId && enq.enquiryId.startsWith(prefix)) {
        const num = parseInt(enq.enquiryId.slice(prefix.length), 10);
        if (!Number.isNaN(num) && num > maxSeq) maxSeq = num;
      }
    }
    return `${prefix}${String(maxSeq + 1).padStart(4, '0')}`;
  }

  findDuplicates({ mobile, email, companyName, excludeEnquiryId }) {
    const state = this.readState();
    const normPhone = normalizePhone(mobile);
    const normEmail = normalizeText(email);
    const normCompany = normalizeText(companyName);

    const matches = [];
    for (const enq of state.enquiries) {
      if (excludeEnquiryId && enq.enquiryId === excludeEnquiryId) continue;
      const reasons = [];
      if (normPhone && normPhone.length >= 8 && normalizePhone(enq.mobile) === normPhone) {
        reasons.push('Mobile Number');
      }
      if (normEmail && normalizeText(enq.email) === normEmail) {
        reasons.push('Email Address');
      }
      if (
        normCompany &&
        normCompany.length >= 4 &&
        (normalizeText(enq.companyName) === normCompany ||
          normalizeText(enq.companyName).includes(normCompany) ||
          normCompany.includes(normalizeText(enq.companyName)))
      ) {
        reasons.push('Company Name');
      }
      if (reasons.length > 0) {
        matches.push({
          enquiryId: enq.enquiryId,
          companyName: enq.companyName,
          contactPerson: enq.contactPerson,
          mobile: enq.mobile,
          email: enq.email,
          expoName: enq.expoName,
          enquiryDate: enq.enquiryDate,
          enquiryStatus: enq.enquiryStatus,
          visitPriority: enq.visitPriority,
          assignedSalesperson: enq.assignedSalesperson,
          matchedOn: reasons,
        });
      }
    }
    return matches;
  }

  findExactDuplicateEnquiry(state, { mobile, email, expoName, excludeEnquiryId }) {
    const normPhone = normalizePhone(mobile);
    const normEmail = normalizeText(email);
    const targetExpo = expoName || FIXED_EXPO_NAME;

    for (const enq of state.enquiries) {
      if (excludeEnquiryId && enq.enquiryId === excludeEnquiryId) continue;
      if ((enq.expoName || FIXED_EXPO_NAME) !== targetExpo) continue;
      const matchedOn = [];
      if (normPhone && normPhone.length >= 8 && normalizePhone(enq.mobile) === normPhone) {
        matchedOn.push('Mobile Number');
      }
      if (normEmail && normalizeText(enq.email) === normEmail) {
        matchedOn.push('Email Address');
      }
      if (matchedOn.length > 0) {
        return { enquiry: enq, matchedOn };
      }
    }
    return null;
  }

  listEnquiries(filters = {}) {
    const state = this.readState();
    let items = [...state.enquiries];

    if (filters.expoName && filters.expoName !== 'ALL') {
      items = items.filter((e) => e.expoName === filters.expoName);
    }
    if (filters.status && filters.status !== 'ALL') {
      items = items.filter((e) => e.enquiryStatus === filters.status);
    }
    if (filters.priority && filters.priority !== 'ALL') {
      items = items.filter((e) => e.visitPriority === filters.priority);
    }
    if (filters.salespersonId && filters.salespersonId !== 'ALL') {
      if (filters.salespersonId === 'UNASSIGNED') {
        items = items.filter((e) => !e.assignedSalespersonId && !e.assignedSalesperson);
      } else {
        items = items.filter((e) => e.assignedSalespersonId === filters.salespersonId);
      }
    }
    if (filters.category && filters.category !== 'ALL') {
      items = items.filter(
        (e) => Array.isArray(e.productCategories) && e.productCategories.includes(filters.category)
      );
    }
    if (filters.dateFrom) {
      items = items.filter((e) => e.enquiryDate >= filters.dateFrom);
    }
    if (filters.dateTo) {
      items = items.filter((e) => e.enquiryDate <= filters.dateTo);
    }
    if (filters.search) {
      const q = normalizeText(filters.search);
      items = items.filter((e) =>
        [
          e.enquiryId,
          e.companyName,
          e.contactPerson,
          e.designation,
          e.mobile,
          e.email,
          e.location,
          e.stateRegion,
          e.expoName,
          e.enquiryRemarks,
          e.assignedSalesperson,
          ...(e.productCategories || []),
        ]
          .join(' ')
          .toLowerCase()
          .includes(q)
      );
    }

    items.sort((a, b) => {
      const dateCmp = String(b.enquiryDate).localeCompare(String(a.enquiryDate));
      if (dateCmp !== 0) return dateCmp;
      return String(b.createdAt).localeCompare(String(a.createdAt));
    });

    return items;
  }

  getEnquiry(enquiryId) {
    const state = this.readState();
    return state.enquiries.find((e) => e.enquiryId === enquiryId) || null;
  }

  validateEnquiryPayload(payload, state, isCreate = true) {
    const errors = {};
    if (isCreate || payload.companyName !== undefined) {
      if (!String(payload.companyName || '').trim()) {
        errors.companyName = 'Company name is required.';
      }
    }
    if (isCreate || payload.contactPerson !== undefined) {
      if (!String(payload.contactPerson || '').trim()) {
        errors.contactPerson = 'Contact person is required.';
      }
    }
    if (isCreate || payload.enquiryDate !== undefined) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(payload.enquiryDate || ''))) {
        errors.enquiryDate = 'Valid enquiry date (YYYY-MM-DD) is required.';
      }
    }
    if (isCreate || payload.mobile !== undefined) {
      if (!isValidMobile(payload.mobile)) {
        errors.mobile = 'Valid mobile/phone number (8–15 digits) is required.';
      }
    }
    if (payload.email !== undefined && String(payload.email).trim()) {
      if (!isValidEmail(payload.email)) {
        errors.email = 'Please enter a valid email address.';
      }
    }
    if (isCreate || payload.productCategories !== undefined) {
      const cats = Array.isArray(payload.productCategories) ? payload.productCategories : [];
      if (cats.length === 0) {
        errors.productCategories = 'Select at least one product category from the master list.';
      } else {
        const activeNames = new Set(
          state.categories.filter((c) => c.active).map((c) => c.name)
        );
        const invalid = cats.filter((c) => !activeNames.has(c));
        if (invalid.length > 0) {
          errors.productCategories = `Unknown or inactive product categories: ${invalid.join(', ')}`;
        }
      }
    }
    if (isCreate || payload.visitPriority !== undefined) {
      if (!VISIT_PRIORITIES.includes(payload.visitPriority)) {
        errors.visitPriority = `Visit priority must be one of: ${VISIT_PRIORITIES.join(', ')}`;
      }
    }
    if (payload.enquiryStatus !== undefined && !ENQUIRY_STATUSES.includes(payload.enquiryStatus)) {
      errors.enquiryStatus = `Status must be one of: ${ENQUIRY_STATUSES.join(', ')}`;
    }
    if (payload.assignedSalespersonId) {
      const sp = state.salesTeam.find(
        (s) => s.id === payload.assignedSalespersonId && s.active
      );
      if (!sp) {
        errors.assignedSalespersonId = 'Assigned salesperson must be an active member from SALES_TEAM.';
      }
    }
    return errors;
  }

  mergeIntoExistingEnquiry(state, existingEnq, payload, matchedOn) {
    const now = new Date().toISOString();
    const index = state.enquiries.findIndex((e) => e.enquiryId === existingEnq.enquiryId);
    const updated = { ...existingEnq };

    const fillIfEmpty = ['designation', 'email', 'location', 'website', 'frontCardImage', 'backCardImage'];
    for (const field of fillIfEmpty) {
      if (!updated[field] && payload[field]) {
        updated[field] = String(payload[field]).trim();
      }
    }
    if (!updated.stateRegion) {
      updated.stateRegion =
        String(payload.stateRegion || '').trim() || inferStateRegion(updated.location || payload.location);
    }

    const categoriesByName = new Map(state.categories.map((c) => [c.name.toLowerCase(), c]));
    const existingIds = new Set(updated.productCategoryIds || []);
    const incomingCats = Array.isArray(payload.productCategories) ? payload.productCategories : [];
    for (const name of incomingCats) {
      const master = categoriesByName.get(String(name).toLowerCase());
      if (master) existingIds.add(master.id);
    }
    updated.productCategoryIds = Array.from(existingIds);
    delete updated.productCategories;

    if ((PRIORITY_RANK[payload.visitPriority] || 0) > (PRIORITY_RANK[updated.visitPriority] || 0)) {
      updated.visitPriority = payload.visitPriority;
    }

    if (payload.tentativeVisitDate && !updated.tentativeVisitDate) {
      updated.tentativeVisitDate = payload.tentativeVisitDate;
      if (updated.enquiryStatus === 'New' || updated.enquiryStatus === 'Assigned') {
        updated.enquiryStatus = 'Visit Planned';
      }
    }
    if (payload.assignedSalespersonId && !updated.assignedSalespersonId) {
      updated.assignedSalespersonId = payload.assignedSalespersonId;
      if (updated.enquiryStatus === 'New') {
        updated.enquiryStatus = 'Assigned';
      }
    }
    if (payload.cardVerified) {
      updated.cardVerified = true;
    }

    const incomingRemarks = String(payload.enquiryRemarks || '').trim();
    if (incomingRemarks && !normalizeText(updated.enquiryRemarks).includes(normalizeText(incomingRemarks))) {
      updated.enquiryRemarks = [updated.enquiryRemarks, incomingRemarks].filter(Boolean).join('\n');
    }

    const noteText =
      String(payload.followUpRemarks || '').trim() ||
      `Merged duplicate capture (matched on ${matchedOn.join(', ')}).`;
    updated.followUpRemarks = noteText;
    const history = Array.isArray(updated.followUpHistory) ? [...updated.followUpHistory] : [];
    history.push({
      timestamp: now,
      actor: payload.capturedBy || 'Expo Booth Rep',
      status: updated.enquiryStatus,
      note: noteText,
    });
    updated.followUpHistory = history;
    updated.updatedAt = now;

    state.enquiries[index] = updated;
    this.writeState(state);
    return {
      ...this.getEnquiry(updated.enquiryId),
      mergedIntoExisting: true,
    };
  }

  createEnquiry(payload) {
    const state = this.readState();
    const errors = this.validateEnquiryPayload(payload, state, true);
    if (Object.keys(errors).length > 0) {
      const err = new Error('Validation failed');
      err.statusCode = 400;
      err.errors = errors;
      throw err;
    }

    const expoName = FIXED_EXPO_NAME;
    const dup = this.findExactDuplicateEnquiry(state, {
      mobile: payload.mobile,
      email: payload.email,
      expoName,
    });
    if (dup) {
      if (payload.duplicateAction === 'merge') {
        return this.mergeIntoExistingEnquiry(state, dup.enquiry, payload, dup.matchedOn);
      }
      const err = new Error(
        `Duplicate enquiry blocked: ${dup.enquiry.enquiryId} (${dup.enquiry.companyName}) already exists with matching ${dup.matchedOn.join(' & ')}.`
      );
      err.statusCode = 409;
      err.code = 'DUPLICATE_ENQUIRY';
      err.duplicate = {
        enquiryId: dup.enquiry.enquiryId,
        companyName: dup.enquiry.companyName,
        contactPerson: dup.enquiry.contactPerson,
        mobile: dup.enquiry.mobile,
        email: dup.enquiry.email,
        enquiryStatus: dup.enquiry.enquiryStatus,
        matchedOn: dup.matchedOn,
      };
      throw err;
    }

    const enquiryId = this.generateEnquiryId(state, payload.enquiryDate);
    const now = new Date().toISOString();

    const assignedSalespersonId = payload.assignedSalespersonId || '';
    const sp = assignedSalespersonId
      ? state.salesTeam.find((s) => s.id === assignedSalespersonId)
      : null;

    let enquiryStatus = payload.enquiryStatus;
    if (!enquiryStatus) {
      if (payload.tentativeVisitDate) {
        enquiryStatus = 'Visit Planned';
      } else if (assignedSalespersonId) {
        enquiryStatus = 'Assigned';
      } else {
        enquiryStatus = 'New';
      }
    }

    const categoriesByName = new Map(state.categories.map((c) => [c.name.toLowerCase(), c]));
    const productCategoryIds = [
      ...new Set(
        (payload.productCategories || [])
          .map((name) => categoriesByName.get(String(name).toLowerCase())?.id)
          .filter(Boolean)
      ),
    ];

    const record = {
      enquiryId,
      expoName,
      enquiryDate: payload.enquiryDate,
      frontCardImage: payload.frontCardImage || '',
      backCardImage: payload.backCardImage || '',
      companyName: String(payload.companyName).trim(),
      contactPerson: String(payload.contactPerson).trim(),
      designation: String(payload.designation || '').trim(),
      mobile: String(payload.mobile).trim(),
      email: String(payload.email || '').trim(),
      location: String(payload.location || '').trim(),
      stateRegion: String(payload.stateRegion || '').trim() || inferStateRegion(payload.location),
      website: String(payload.website || '').trim(),
      mobileVerified: Boolean(payload.mobileVerified),
      emailVerified: Boolean(payload.emailVerified),
      cardVerified: Boolean(payload.cardVerified),
      productCategoryIds,
      enquiryRemarks: String(payload.enquiryRemarks || '').trim(),
      visitPriority: payload.visitPriority,
      tentativeVisitDate: payload.tentativeVisitDate || '',
      assignedSalespersonId,
      enquiryStatus,
      followUpRemarks: String(payload.followUpRemarks || '').trim(),
      followUpHistory: [
        {
          timestamp: now,
          actor: payload.capturedBy || 'Expo Booth Rep',
          status: enquiryStatus,
          note:
            String(payload.followUpRemarks || '').trim() ||
            `Enquiry captured at ${expoName}${sp ? ` and assigned to ${sp.name}` : ''}.`,
        },
      ],
      createdAt: now,
      updatedAt: now,
    };

    state.enquiries.push(record);
    this.writeState(state);
    return this.getEnquiry(enquiryId);
  }

  updateEnquiry(enquiryId, payload) {
    const state = this.readState();
    const index = state.enquiries.findIndex((e) => e.enquiryId === enquiryId);
    if (index === -1) {
      const err = new Error(`Enquiry ${enquiryId} not found`);
      err.statusCode = 404;
      throw err;
    }

    const existing = state.enquiries[index];
    const errors = this.validateEnquiryPayload(payload, state, false);
    if (Object.keys(errors).length > 0) {
      const err = new Error('Validation failed');
      err.statusCode = 400;
      err.errors = errors;
      throw err;
    }

    const nextMobile = payload.mobile !== undefined ? payload.mobile : existing.mobile;
    const nextEmail = payload.email !== undefined ? payload.email : existing.email;
    const dup = this.findExactDuplicateEnquiry(state, {
      mobile: nextMobile,
      email: nextEmail,
      expoName: payload.expoName || existing.expoName,
      excludeEnquiryId: enquiryId,
    });
    if (dup) {
      const err = new Error(
        `Update would duplicate ${dup.enquiry.enquiryId} (${dup.enquiry.companyName}) on ${dup.matchedOn.join(' & ')}.`
      );
      err.statusCode = 409;
      err.code = 'DUPLICATE_ENQUIRY';
      throw err;
    }

    const now = new Date().toISOString();
    const updated = { ...existing };

    const editableTextFields = [
      'companyName',
      'contactPerson',
      'designation',
      'mobile',
      'email',
      'location',
      'stateRegion',
      'website',
      'enquiryRemarks',
      'tentativeVisitDate',
      'expoName',
      'enquiryDate',
    ];

    for (const field of editableTextFields) {
      if (payload[field] !== undefined) {
        updated[field] = String(payload[field] || '').trim();
      }
    }

    if (payload.location !== undefined && payload.stateRegion === undefined) {
      updated.stateRegion = inferStateRegion(updated.location) || updated.stateRegion;
    }

    if (payload.mobileVerified !== undefined) {
      updated.mobileVerified = Boolean(payload.mobileVerified);
    }
    if (payload.emailVerified !== undefined) {
      updated.emailVerified = Boolean(payload.emailVerified);
    }
    if (payload.cardVerified !== undefined) {
      updated.cardVerified = Boolean(payload.cardVerified);
    }
    if (payload.productCategories !== undefined) {
      const categoriesByName = new Map(state.categories.map((c) => [c.name.toLowerCase(), c]));
      updated.productCategoryIds = [
        ...new Set(
          payload.productCategories
            .map((name) => categoriesByName.get(String(name).toLowerCase())?.id)
            .filter(Boolean)
        ),
      ];
      delete updated.productCategories;
    }
    if (payload.visitPriority !== undefined) {
      updated.visitPriority = payload.visitPriority;
    }

    let nextSalespersonName = existing.assignedSalesperson || '';
    if (payload.assignedSalespersonId !== undefined) {
      updated.assignedSalespersonId = payload.assignedSalespersonId || '';
      if (updated.assignedSalespersonId) {
        const sp = state.salesTeam.find((s) => s.id === updated.assignedSalespersonId);
        nextSalespersonName = sp ? sp.name : '';
      } else {
        nextSalespersonName = '';
      }
    }

    if (payload.enquiryStatus !== undefined) {
      updated.enquiryStatus = payload.enquiryStatus;
    } else if (
      payload.assignedSalespersonId &&
      existing.enquiryStatus === 'New' &&
      !updated.tentativeVisitDate
    ) {
      updated.enquiryStatus = 'Assigned';
    } else if (
      payload.tentativeVisitDate &&
      (existing.enquiryStatus === 'New' || existing.enquiryStatus === 'Assigned')
    ) {
      updated.enquiryStatus = 'Visit Planned';
    }

    const newNote = String(payload.newFollowUpNote || payload.followUpRemarks || '').trim();
    const changedSummary = [];
    if (updated.enquiryStatus !== existing.enquiryStatus) {
      changedSummary.push(`Status → ${updated.enquiryStatus}`);
    }
    if (updated.visitPriority !== existing.visitPriority) {
      changedSummary.push(`Priority → ${updated.visitPriority}`);
    }
    if (updated.tentativeVisitDate !== existing.tentativeVisitDate) {
      changedSummary.push(
        updated.tentativeVisitDate
          ? `Visit Date → ${updated.tentativeVisitDate}`
          : 'Visit Date cleared'
      );
    }
    if (nextSalespersonName !== (existing.assignedSalesperson || '')) {
      changedSummary.push(
        nextSalespersonName
          ? `Assigned → ${nextSalespersonName}`
          : 'Unassigned'
      );
    }

    if (newNote) {
      updated.followUpRemarks = newNote;
    }

    if (newNote || changedSummary.length > 0) {
      const history = Array.isArray(existing.followUpHistory)
        ? [...existing.followUpHistory]
        : [];
      history.push({
        timestamp: now,
        actor: payload.updatedBy || nextSalespersonName || 'Sales Team',
        status: updated.enquiryStatus,
        note: [changedSummary.join(' · '), newNote].filter(Boolean).join(' — '),
      });
      updated.followUpHistory = history;
    }

    updated.updatedAt = now;
    state.enquiries[index] = updated;
    this.writeState(state);
    return this.getEnquiry(enquiryId);
  }

  deleteEnquiry(enquiryId) {
    const state = this.readState();
    const index = state.enquiries.findIndex((e) => e.enquiryId === enquiryId);
    if (index === -1) {
      const err = new Error(`Enquiry ${enquiryId} not found`);
      err.statusCode = 404;
      throw err;
    }
    const [removed] = state.enquiries.splice(index, 1);
    this.writeState(state);
    return removed;
  }

  addCategory({ name, description }) {
    const state = this.readState();
    const cleanName = String(name || '').trim();
    if (!cleanName) {
      const err = new Error('Category name is required');
      err.statusCode = 400;
      throw err;
    }
    if (state.categories.some((c) => normalizeText(c.name) === normalizeText(cleanName))) {
      const err = new Error('Category already exists');
      err.statusCode = 409;
      throw err;
    }
    let maxNum = 0;
    for (const c of state.categories) {
      const m = String(c.id || '').match(/^CAT-(\d+)$/);
      if (m) {
        const n = parseInt(m[1], 10);
        if (n > maxNum) maxNum = n;
      }
    }
    const category = {
      id: `CAT-${String(maxNum + 1).padStart(2, '0')}`,
      name: cleanName,
      description: String(description || '').trim(),
      active: true,
    };
    state.categories.push(category);
    this.writeState(state);
    return category;
  }

  updateCategory(id, patch) {
    const state = this.readState();
    const cat = state.categories.find((c) => c.id === id);
    if (!cat) {
      const err = new Error('Category not found');
      err.statusCode = 404;
      throw err;
    }
    if (patch.name !== undefined) {
      const cleanName = String(patch.name).trim();
      if (!cleanName) {
        const err = new Error('Category name is required');
        err.statusCode = 400;
        throw err;
      }
      if (
        state.categories.some(
          (c) => c.id !== id && normalizeText(c.name) === normalizeText(cleanName)
        )
      ) {
        const err = new Error('Category already exists');
        err.statusCode = 409;
        throw err;
      }
      cat.name = cleanName;
    }
    if (patch.description !== undefined) {
      cat.description = String(patch.description).trim();
    }
    if (patch.active !== undefined) {
      cat.active = Boolean(patch.active);
    }
    this.writeState(state);
    return cat;
  }

  deleteCategory(id) {
    const state = this.readState();
    const idx = state.categories.findIndex((c) => c.id === id);
    if (idx === -1) {
      const err = new Error('Category not found');
      err.statusCode = 404;
      throw err;
    }
    const [removed] = state.categories.splice(idx, 1);
    for (const enq of state.enquiries) {
      if (Array.isArray(enq.productCategoryIds)) {
        enq.productCategoryIds = enq.productCategoryIds.filter((cid) => cid !== id);
      }
      if (Array.isArray(enq.productCategories)) {
        enq.productCategories = enq.productCategories.filter(
          (name) => normalizeText(name) !== normalizeText(removed.name)
        );
      }
    }
    this.writeState(state);
    return removed;
  }

  assertUniqueSalesperson(state, { name, email, phone, region }, excludeId = '') {
    const normEmail = normalizeText(email);
    const normPhone = normalizePhone(phone);
    const normName = normalizeText(name);
    const normRegion = normalizeText(region || 'Pan India');

    for (const s of state.salesTeam) {
      if (excludeId && s.id === excludeId) continue;
      if (normEmail && normalizeText(s.email) === normEmail) {
        const err = new Error(`Salesperson with email "${email}" already exists (${s.id}).`);
        err.statusCode = 409;
        throw err;
      }
      if (normPhone && normPhone.length >= 8 && normalizePhone(s.phone) === normPhone) {
        const err = new Error(`Salesperson with phone "${phone}" already exists (${s.id}).`);
        err.statusCode = 409;
        throw err;
      }
      if (
        normName &&
        normalizeText(s.name) === normName &&
        normalizeText(s.region || 'Pan India') === normRegion
      ) {
        const err = new Error(`Salesperson "${name}" already exists in ${region || 'Pan India'} (${s.id}).`);
        err.statusCode = 409;
        throw err;
      }
    }
  }

  addSalesperson({ name, email, phone, region }) {
    const state = this.readState();
    const cleanName = String(name || '').trim();
    if (!cleanName) {
      const err = new Error('Salesperson name is required');
      err.statusCode = 400;
      throw err;
    }
    if (email && !isValidEmail(email)) {
      const err = new Error('Invalid salesperson email');
      err.statusCode = 400;
      throw err;
    }
    const cleanEmail = String(email || '').trim();
    const cleanPhone = String(phone || '').trim();
    const cleanRegion = String(region || '').trim() || 'Pan India';
    this.assertUniqueSalesperson(state, {
      name: cleanName,
      email: cleanEmail,
      phone: cleanPhone,
      region: cleanRegion,
    });

    let maxNum = 0;
    for (const s of state.salesTeam) {
      const m = String(s.id || '').match(/^SP-(\d+)$/);
      if (m) {
        const n = parseInt(m[1], 10);
        if (n > maxNum) maxNum = n;
      }
    }
    const nextNum = maxNum + 1;
    const person = {
      id: `SP-${String(nextNum).padStart(2, '0')}`,
      name: cleanName,
      email: cleanEmail,
      phone: cleanPhone,
      region: cleanRegion,
      active: true,
    };
    state.salesTeam.push(person);
    this.writeState(state);
    return person;
  }

  updateSalesperson(id, patch) {
    const state = this.readState();
    const sp = state.salesTeam.find((s) => s.id === id);
    if (!sp) {
      const err = new Error('Salesperson not found');
      err.statusCode = 404;
      throw err;
    }
    const nextName =
      patch.name !== undefined && String(patch.name).trim() ? String(patch.name).trim() : sp.name;
    let nextEmail = sp.email;
    if (patch.email !== undefined) {
      if (patch.email && !isValidEmail(patch.email)) {
        const err = new Error('Invalid salesperson email');
        err.statusCode = 400;
        throw err;
      }
      nextEmail = String(patch.email).trim();
    }
    const nextPhone = patch.phone !== undefined ? String(patch.phone).trim() : sp.phone;
    const nextRegion =
      patch.region !== undefined ? String(patch.region).trim() || 'Pan India' : sp.region;

    this.assertUniqueSalesperson(
      state,
      { name: nextName, email: nextEmail, phone: nextPhone, region: nextRegion },
      id
    );

    sp.name = nextName;
    sp.email = nextEmail;
    sp.phone = nextPhone;
    sp.region = nextRegion;
    if (patch.active !== undefined) sp.active = Boolean(patch.active);
    this.writeState(state);
    return sp;
  }

  deleteSalesperson(id) {
    const state = this.readState();
    const idx = state.salesTeam.findIndex((s) => s.id === id);
    if (idx === -1) {
      const err = new Error('Salesperson not found');
      err.statusCode = 404;
      throw err;
    }
    const [removed] = state.salesTeam.splice(idx, 1);
    this.writeState(state);
    return removed;
  }

  getCsvContent(tableName) {
    const allowed = new Set([
      'EXPO_ENQUIRIES',
      'PRODUCT_CATEGORIES',
      'SALES_TEAM',
      'ENQUIRY_CATEGORIES',
    ]);
    if (!allowed.has(tableName)) {
      const err = new Error('Unknown export table');
      err.statusCode = 400;
      throw err;
    }
    const state = this.readState();
    this.syncCsvFiles(state);
    return fs.readFileSync(path.join(this.dataDir, `${tableName}.csv`), 'utf8');
  }
}

function inferStateRegion(location) {
  const loc = String(location || '').toLowerCase();
  const map = [
    ['maharashtra', 'Maharashtra'],
    ['pune', 'Maharashtra'],
    ['mumbai', 'Maharashtra'],
    ['nashik', 'Maharashtra'],
    ['aurangabad', 'Maharashtra'],
    ['tamil nadu', 'Tamil Nadu'],
    ['chennai', 'Tamil Nadu'],
    ['hosur', 'Tamil Nadu'],
    ['coimbatore', 'Tamil Nadu'],
    ['gujarat', 'Gujarat'],
    ['ahmedabad', 'Gujarat'],
    ['rajkot', 'Gujarat'],
    ['vadodara', 'Gujarat'],
    ['surat', 'Gujarat'],
    ['karnataka', 'Karnataka'],
    ['bengaluru', 'Karnataka'],
    ['bangalore', 'Karnataka'],
    ['belagavi', 'Karnataka'],
    ['haryana', 'Haryana'],
    ['gurugram', 'Haryana'],
    ['faridabad', 'Haryana'],
    ['manesar', 'Haryana'],
    ['punjab', 'Punjab'],
    ['ludhiana', 'Punjab'],
    ['delhi', 'Delhi NCR'],
    ['noida', 'Uttar Pradesh'],
    ['uttar pradesh', 'Uttar Pradesh'],
    ['telangana', 'Telangana'],
    ['hyderabad', 'Telangana'],
    ['west bengal', 'West Bengal'],
    ['kolkata', 'West Bengal'],
    ['jharkhand', 'Jharkhand'],
    ['jamshedpur', 'Jharkhand'],
  ];
  for (const [needle, label] of map) {
    if (loc.includes(needle)) return label;
  }
  return 'Other / Unspecified';
}

module.exports = {
  ExpoStore,
  inferStateRegion,
  isValidEmail,
  isValidMobile,
  normalizePhone,
};
