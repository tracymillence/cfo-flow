// Order of dining members requested by user
const WORK_MEMBER_SORT_ORDER = [
  'yến',
  'thịnh',
  'long',
  'hải',
  'tuyết ngân',
  'như ý',
  'dương',
  'thu ngân',
  'hoài',
  'ngọc tuyền',
  'quỳnh',
  'phụng',
  'nguyên',
  'hp'
];

const FAMILY_MEMBER_SORT_ORDER = [
  'yến',
  'thịnh',
  'long',
  'hải',
  'thuý (tôi)',
  'thúy (tôi)',
  'thuý',
  'thúy',
  'bảo (người yêu tôi)',
  'bảo'
];

function normalizeMemberName(name) {
  if (!name) return '';
  return name.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ');
}

function isOwnerMemberClient(memberOrName, personKey = '') {
  if (!memberOrName && !personKey) return false;
  if (typeof memberOrName === 'object' && memberOrName !== null) {
    if (memberOrName.isOwner) return true;
    return isOwnerMemberClient(memberOrName.name || memberOrName.personName || '', memberOrName.personKey || '');
  }
  const rawName = String(memberOrName || '').trim().toLowerCase();
  const normName = normalizeMemberName(rawName);
  const normKey = normalizeMemberName(personKey || '');
  if (normName === 'toi' || normKey === 'toi') return true;
  if (/\(\s*(tôi|toi|chủ sổ|chu so|me|owner)\s*\)/i.test(rawName)) return true;
  return false;
}

function getMemberLookupKeysClient(group, personKey, name) {
  const keys = new Set();
  const g = group || 'work';
  if (personKey) {
    const pk = normalizeMemberName(personKey);
    if (pk) {
      keys.add(`${g}_${pk}`);
      keys.add(`${g}_${normalizeMemberName(personKey.replace(/\(.*?\)/g, ''))}`);
    }
  }
  if (name) {
    const nk = normalizeMemberName(name);
    if (nk) {
      keys.add(`${g}_${nk}`);
      keys.add(`${g}_${normalizeMemberName(name.replace(/\(.*?\)/g, ''))}`);
    }
  }
  return Array.from(keys).filter(k => !k.endsWith('_'));
}

function getMemberSortIndex(name, group = 'work') {
  if (!name) return 999;
  const norm = normalizeMemberName(name);
  if (group === 'family') {
    const idx = FAMILY_MEMBER_SORT_ORDER.findIndex(o => normalizeMemberName(o) === norm);
    return idx !== -1 ? idx : 999;
  }
  const idx = WORK_MEMBER_SORT_ORDER.findIndex(o => normalizeMemberName(o) === norm);
  return idx !== -1 ? idx : 999;
}

function cashFlowApp() {
  return {
    loading: true,
    error: null,

    // ==================== AUTH & CURRENT USER STATE ====================
    authToken: localStorage.getItem('cfo_token') || '',
    currentUser: null,
    isLoggedIn: false,
    userDropdownOpen: false,
    loginForm: {
      username: '',
      password: '',
      error: '',
      loading: false,
      showPassword: false,
      theme: localStorage.getItem('cfo_login_theme') || 'light'
    },

    // ==================== RBAC USER MANAGEMENT STATE ====================
    usersList: [],
    loadingUsers: false,
    editingUserId: null,
    userModalForm: {
      username: '',
      password: '12345678',
      fullName: '',
      phone: '',
      role: 'member',
      isActive: true,
      permissions: {
        viewOverview: true,
        manageAccounts: false,
        manageTransactions: false,
        manageDiningWork: true,
        manageDiningFamily: false,
        viewDining: false,
        managePersonalHub: false,
        manageDebts: false,
        manageUsers: false,
        manageConfig: false
      }
    },

    dashboard: {
      accounts: { totalCash: 0, list: [], hubs: {} },
      supplierPot: { totalAmount: 0, suppliers: [] },
      card1_cash: { totalCash: 0, spendableCash: 0, supplierPot: 0 },
      card2_weekly: { limit: 1500000, spent: 0, percent: 0, isWarning: false, isBrake: false, breakdown: {} },
      card4_dining: {
        billPaidTotal: 0,
        billCount: 0,
        totalTopups: 0,
        topupCount: 0,
        totalBorrowed: 0,
        colleaguesEatenTotal: 0,
        myShareTotal: 0,
        totalSurplusFund: 0,
        surplusCount: 0,
        totalDebtReceivable: 0,
        debtCount: 0,
        members: [],
        bills: [],
        settlements: [],
        work: null,
        family: null,
        combined: null,
        allMembers: []
      },
      card4_personal_hub: {
        monthlyBudget: 6000000,
        savingsRate: 15,
        targetSavings: 900000,
        actualSavings: 0,
        savingsList: [],
        totalFixedBills: 0,
        paidFixedBills: 0,
        pendingFixedBills: 0,
        fixedBillsList: [],
        spendableFlexibleMonthly: 0,
        currentMonthFlexibleSpent: 0,
        remainingFlexibleMonthly: 0,
        weeklyLimit: 1500000,
        weeklySpent: 0,
        weeklyRemaining: 0,
        weeklyPercent: 0,
        allExpenses: []
      },
      transactions: [],
      reminders: [],
      allDebts: [],
      debtSummary: { totalReceivable: 0, totalPayable: 0 },
      allOrders: []
    },

    // View tabs
    activeTab: 'overview',
    diningCategory: 'work', // 'work' (Ăn nhóm đồng nghiệp) | 'family' (Quỹ gia đình) | 'all' (Tất cả)
    diningTab: 'members',   // 'members' | 'bills' | 'settlements'
    diningMemberView: (typeof window !== 'undefined' && window.innerWidth < 640) ? 'cards' : 'excel', // 'excel' (Bảng Excel) | 'cards' (Dạng Thẻ)
    memberFilter: 'all',    // 'all' | 'surplus' | 'debt'
    personalTab: 'fixed',   // 'fixed' (Hóa đơn cố định) | 'savings' (Sổ tiết kiệm) | 'spending' (Ăn ngoài & Mua sắm)
    debtFilter: 'all',      // 'all' | 'receivable' | 'payable' | 'pending' | 'paid'
    txFilter: {
      type: 'all',
      accountName: 'all',
      hubRole: 'all'
    },

    // Editing Trackers
    editingAccountId: null,
    editingSupplierId: null,
    editingReminderId: null,
    editingDebtId: null,
    editingOrderId: null,
    editingDiningId: null,
    editingSettlementId: null,
    editingMemberId: null,
    editingTransactionId: null,
    editingPersonalId: null,

    // ==================== FORMS ====================
    accountForm: {
      name: '',
      type: 'bank',
      balance: '',
      accountNumber: '',
      hubRole: 'hub1_income',
      isLockedVault: false,
      note: ''
    },

    supplierForm: {
      supplierName: '',
      remainingAmount: '',
      dueDate: '',
      phone: '',
      bankInfo: '',
      notes: ''
    },

    reminderForm: {
      date: new Date().toISOString().slice(0, 10),
      title: '',
      amount: '',
      type: 'expense',
      hubRole: 'hub1_income',
      notes: ''
    },

    // ==================== DỰ BÁO DÒNG TIỀN TƯƠNG LAI (UPCOMING CASH FLOW) ====================
    upcomingList: [],
    upcomingLoading: false,
    upcomingFilterRange: 'all', // 'all' | '7days' | '30days' | 'custom'
    upcomingCustomStart: '',
    upcomingCustomEnd: '',
    projectionHealth: null,
    upcomingFilterHub: 'all',   // 'all' | 'hub1_income' | 'hub2_dining' | 'hub3_family' | 'hub4_personal'
    editingUpcomingId: null,
    upcomingForm: {
      type: 'expense',          // 'income' (Dự Thu) | 'expense' (Dự Chi)
      amount: '',
      title: '',
      date: new Date().toISOString().slice(0, 10),
      hubRole: 'hub1_income',   // Dropdown chọn 1 trong 4 Hub hiện tại
      accountName: '',          // Tài khoản ngân hàng dự kiến hạch toán
      notes: ''
    },

    debtForm: {
      type: 'receivable',
      termType: 'timed', // 'timed' (Có thời hạn -> đồng bộ Timeline) | 'open_ended' (Không thời hạn -> chỉ theo dõi)
      personName: '',
      amount: '',
      dueDate: new Date().toISOString().slice(0, 10),
      hubRole: 'hub4_personal',
      originAccount: '', // Ngân hàng phát sinh lúc tạo nợ (mặc định bỏ trống để không trừ/cộng nhầm nợ cũ)
      originDate: new Date().toISOString().slice(0, 10),
      status: 'pending',
      settledAccount: '',
      syncToAccount: true,
      note: ''
    },
    debtPartialForm: {
      debtId: null,
      personName: '',
      type: 'payable',
      totalAmount: 0,
      paidAmount: 0,
      remainingAmount: 0,
      payAmount: '',
      accountName: 'Vietcombank',
      syncToAccount: true,
      date: new Date().toISOString().slice(0, 10),
      note: '',
      loading: false
    },
    selectedDebtIds: [],
    debtSettlementForm: {
      debtIds: [],
      action: 'paid', // 'paid' | 'pending'
      targetStatus: 'paid',
      accountName: 'Vietcombank',
      syncToAccount: true,
      date: new Date().toISOString().slice(0, 10),
      loading: false,
      title: 'Tất toán khoản nợ & Chọn Ngân hàng',
      summaryTitle: '',
      receivableAmount: 0,
      payableAmount: 0,
      receivableCount: 0,
      payableCount: 0
    },

    serviceOrderForm: {
      _id: null,
      customerName: '',
      serviceName: '',
      salePrice: '',
      costPrice: '',
      supplierName: '',
      customerPaid: false,
      supplierPaid: false,
      receivedAccount: 'Vietcombank',
      supplierPaidAccount: 'Vietcombank',
      syncCustomerAccount: true,
      syncSupplierAccount: true,
      date: new Date().toISOString().slice(0, 10),
      note: ''
    },
    serviceOrderFilter: 'active', // 'active' | 'unpaid_customer' | 'unpaid_supplier' | 'archived' | 'all'
    serviceOrderCustomerFilter: '', // customerKey để lọc nhanh Sổ Đơn Hàng theo 1 khách
    serviceOrderArchiveMonth: '', // 'YYYY-MM' lọc tháng trong Kho lưu trữ
    serviceOrderSearch: '',
    orderCustomerIsNew: false, // false: chọn khách đã tạo (dropdown), true: nhập tên khách hàng mới
    selectedOrderIds: [],
    customerDebtModal: {
      customerKey: '',
      filter: 'unpaid', // 'unpaid' | 'all' | 'paid'
      selectedOrderIds: []
    },
    orderSettlementForm: {
      orderIds: [],
      action: 'customer_paid', // 'customer_paid' | 'customer_unpaid' | 'supplier_paid' | 'supplier_unpaid' | 'both_paid'
      mode: 'customer_paid',
      accountName: 'Vietcombank',
      supplierAccountName: 'Vietcombank',
      receivedAccount: 'Vietcombank',
      supplierPaidAccount: 'Vietcombank',
      syncToAccount: true,
      date: new Date().toISOString().slice(0, 10),
      loading: false,
      title: 'Xác nhận thanh toán & Chọn Ngân hàng',
      summaryTitle: '',
      totalCustomerAmount: 0,
      totalSupplierAmount: 0,
      customerCount: 0,
      supplierCount: 0
    },

    quickMemberName: '',
    quickMemberLoading: false,

    // Sổ Giao Dịch Thu / Chi (Request 1)
    transactionForm: {
      date: new Date().toISOString().slice(0, 10),
      title: '',
      amount: '',
      type: 'expense', // 'expense' | 'income' | 'transfer'
      accountName: 'Vietcombank',
      toAccountName: '',
      category: 'Ăn uống cá nhân',
      hubRole: 'hub4_personal',
      impactsWeeklyLimit: true,
      notes: ''
    },

    // Sổ Ăn & Quỹ Nhóm / Gia Đình (Request 2)
    diningBillForm: {
      category: 'work', // 'work' | 'family'
      mealTitle: 'Cơm trưa văn phòng',
      date: new Date().toISOString().slice(0, 10),
      totalBill: 150000,
      paidAccount: 'Vietcombank',
      deductFromAccount: true,
      deductWeeklyLimit: true,
      splitMode: 'equal', // 'equal' | 'custom'
      includeMe: true,
      myShare: 0,
      participants: [], // [{ personKey, name, selected, customAmount }]
      notes: ''
    },

    settlementForm: {
      category: 'work',
      personName: '',
      amount: '',
      direction: 'in', // 'in' = nạp tiền/trả nợ, 'out' = mượn quỹ
      topupKind: 'prepaid',
      accountName: 'Vietcombank',
      addToAccount: true,
      note: '',
      date: new Date().toISOString().slice(0, 10)
    },

    memberForm: {
      name: '',
      group: 'work', // 'work' | 'family'
      openingBalance: 0,
      phone: '',
      note: ''
    },

    // Cấn trừ / chuyển số dư giữa 2 sổ (Ăn nhóm & Gia đình)
    diningTransferForm: {
      memberName: '',
      fromCategory: 'work',
      toCategory: 'family',
      amount: '',
      date: new Date().toISOString().slice(0, 10),
      note: ''
    },

    // Chi phí cá nhân & Hóa đơn cố định (Hub 4)
    selectedFixedBillMonth: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date()).slice(0, 7),
    personalExpenseForm: {
      title: '',
      category: 'streaming_tech', // health_fitness | streaming_tech | living_utility | savings | flexible_spending
      type: 'fixed_bill', // fixed_bill | savings_deposit | flexible
      amount: '',
      cycle: 'monthly',
      dueDay: 5,
      status: 'pending',
      paidAccount: 'Vietcombank',
      deductFromAccount: true,
      notes: ''
    },

    personalConfigForm: {
      hub4MonthlyBudget: 6000000,
      savingsRate: 15,
      weeklyLimit: 1500000
    },

    configForm: {
      initialCash: 3741742,
      weeklyLimit: 1500000
    },

    // Modals visibility state
    modals: {
      account: false,
      supplier: false,
      reminder: false,
      debt: false,
      service: false,
      diningBill: false,
      settlement: false,
      member: false,
      transaction: false,
      config: false,
      transfer: false,
      personalExpense: false,
      personalConfig: false,
      userManagement: false,
      userEdit: false,
      changePassword: false,
      correctionRequest: false,
      correctionList: false,
      memberStatement: false,
      supplierHistory: false,
      supplierPayment: false,
      upcomingComplete: false,
      orderSettlement: false,
      debtSettlement: false,
      debtPartial: false,
      customerDebt: false
    },

    selectedSupplierForHistory: null,

    upcomingCompleteModal: {
      id: '',
      title: '',
      type: 'expense',
      amount: 0,
      hubRole: 'hub1_income',
      accountName: 'Vietcombank',
      syncToAccount: true,
      impactsWeeklyLimit: false,
      date: new Date().toISOString().slice(0, 10),
      note: '',
      loading: false
    },

    supplierPaymentModal: {
      mode: 'pay', // 'pay' | 'sync_payment' | 'batch_all'
      supplierId: '',
      supplierName: '',
      paymentId: '',
      remainingAmount: 0,
      amount: 0,
      accountName: 'Vietcombank',
      deductFromAccount: true,
      date: new Date().toISOString().slice(0, 10),
      note: '',
      loading: false
    },

    // Sao kê & lịch sử thu chi từng thành viên (Member Statements)
    selectedMemberStatement: null,
    memberStatementHistory: [],
    memberStatementFilter: 'all',

    // Quản lý yêu cầu chỉnh sửa sổ quỹ (Correction Requests)
    correctionRequests: {
      list: [],
      pendingCount: 0,
      loading: false,
      filter: 'all'
    },
    newCorrectionForm: {
      category: 'work',
      targetType: 'bill',
      targetTitle: '',
      amount: '',
      reason: '',
      loading: false,
      error: ''
    },

    // Form đổi mật khẩu
    changePasswordForm: {
      oldPassword: '',
      newPassword: '',
      confirmPassword: '',
      showOld: false,
      showNew: false,
      loading: false,
      error: ''
    },

    // Toast
    toast: { show: false, message: '' },

    async init() {
      if (this.authToken) {
        const tokenToVerify = this.authToken;
        try {
          const res = await fetch('/api/auth/me', {
            headers: { 'Authorization': `Bearer ${tokenToVerify}` }
          });
          const data = await res.json();
          // Nếu trong lúc chờ /api/auth/me người dùng đã bấm đăng nhập mới thì không ghi đè
          if (this.authToken !== tokenToVerify) return;
          if (data.success && data.user) {
            this.currentUser = data.user;
            this.isLoggedIn = true;
            this.ensureValidActiveTab();
            await this.fetchDashboard();
          } else {
            this.logout(false, false);
          }
        } catch (e) {
          if (this.authToken === tokenToVerify && !this.isLoggedIn) {
            this.logout(false, false);
          }
        }
      } else {
        this.isLoggedIn = false;
        this.loading = false;
      }
    },

    ensureValidActiveTab() {
      if (!this.currentUser) return;
      const p = this.currentUser.permissions || {};
      const isAdmin = Boolean(this.currentUser.isAdmin);

      if (isAdmin) return;

      const isAllowed = {
        overview: Boolean(p.viewOverview),
        transactions: Boolean(p.manageTransactions),
        dining: Boolean(p.manageDiningWork || p.manageDiningFamily || p.viewDining),
        personal: Boolean(p.managePersonalHub),
        debts: Boolean(p.manageDebts)
      };

      // Nếu tab hiện tại không được phép xem -> tự động chuyển sang tab đầu tiên được phép
      if (!isAllowed[this.activeTab]) {
        if (isAllowed.dining) {
          this.activeTab = 'dining';
        } else if (isAllowed.transactions) {
          this.activeTab = 'transactions';
        } else if (isAllowed.personal) {
          this.activeTab = 'personal';
        } else if (isAllowed.debts) {
          this.activeTab = 'debts';
        } else if (isAllowed.overview) {
          this.activeTab = 'overview';
        }
      }

      // Tự động chọn đúng phân hệ trong sổ ăn nếu chỉ có quyền 1 bên
      if (this.activeTab === 'dining') {
        if (p.manageDiningFamily && !p.manageDiningWork) {
          this.diningCategory = 'family';
        } else if (p.manageDiningWork && !p.manageDiningFamily) {
          this.diningCategory = 'work';
        }
      }
    },

    hasPermission(perm) {
      if (!this.currentUser) return false;
      if (this.currentUser.isAdmin) return true;
      if (this.currentUser.permissions && this.currentUser.permissions[perm]) return true;
      return false;
    },

    get canManageDining() {
      if (!this.currentUser) return false;
      if (this.currentUser.isAdmin) return true;
      return Boolean(this.currentUser.permissions?.manageDiningWork || this.currentUser.permissions?.manageDiningFamily);
    },

    canManageRequest(req) {
      if (!this.currentUser) return false;
      if (this.currentUser.isAdmin) return true;
      if (!req) return this.canManageDining;
      if (req.category === 'family') {
        return Boolean(this.currentUser.permissions?.manageDiningFamily);
      }
      if (req.category === 'work') {
        return Boolean(this.currentUser.permissions?.manageDiningWork);
      }
      return this.canManageDining;
    },

    async authFetch(url, options = {}) {
      const headers = options.headers ? { ...options.headers } : {};
      if (!headers['Content-Type'] && options.body && typeof options.body === 'string') {
        headers['Content-Type'] = 'application/json';
      }
      if (this.authToken) {
        headers['Authorization'] = `Bearer ${this.authToken}`;
      }
      const res = await fetch(url, { ...options, headers });
      if (res.status === 401) {
        this.logout(false);
        throw new Error('Phiên đăng nhập đã hết hạn hoặc tài khoản bị khóa. Vui lòng đăng nhập lại.');
      }
      return res;
    },

    async submitLogin() {
      if (this.loginForm.loading) return;
      if (!this.loginForm.username.trim() || !this.loginForm.password.trim()) {
        this.loginForm.error = 'Vui lòng điền đầy đủ tên đăng nhập và mật khẩu!';
        return;
      }
      this.loginForm.loading = true;
      this.loginForm.error = '';
      try {
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: this.loginForm.username.trim(),
            password: this.loginForm.password.trim()
          })
        });
        const data = await res.json();
        if (data.success) {
          this.authToken = data.token;
          localStorage.setItem('cfo_token', data.token);
          this.currentUser = data.user;
          this.isLoggedIn = true;
          this.ensureValidActiveTab();
          this.loginForm.password = '';
          this.loginForm.error = '';
          this.notify(`Xin chào, ${data.user.fullName}!`);
          try {
            await this.fetchDashboard();
          } catch (_) {}
        } else {
          this.loginForm.error = data.error || 'Tên đăng nhập hoặc mật khẩu không chính xác';
        }
      } catch (err) {
        this.loginForm.error = 'Lỗi kết nối máy chủ: ' + err.message;
      } finally {
        this.loginForm.loading = false;
      }
    },

    toggleLoginTheme() {
      this.loginForm.theme = this.loginForm.theme === 'light' ? 'dark' : 'light';
      localStorage.setItem('cfo_login_theme', this.loginForm.theme);
    },

    async logout(callApi = true, showNotify = true) {
      if (callApi && this.authToken) {
        try {
          await fetch('/api/auth/logout', {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${this.authToken}` }
          });
        } catch (e) {}
      }
      this.authToken = '';
      this.currentUser = null;
      this.isLoggedIn = false;
      localStorage.removeItem('cfo_token');
      if (showNotify) {
        this.notify('Đã đăng xuất tài khoản.');
      }
    },

    // ==================== RBAC & USER MANAGEMENT METHODS ====================
    async fetchUsersList() {
      this.loadingUsers = true;
      try {
        const res = await this.authFetch('/api/admin/users');
        const data = await res.json();
        if (data.success) {
          this.usersList = data.users || [];
        } else {
          this.notify(data.error || 'Không thể tải danh sách người dùng');
        }
      } catch (err) {
        this.notify(err.message);
      } finally {
        this.loadingUsers = false;
      }
    },

    openUserManagementModal() {
      this.fetchUsersList();
      this.modals.userManagement = true;
    },

    openAddUserModal() {
      this.editingUserId = null;
      this.userModalForm = {
        username: '',
        password: '12345678',
        fullName: '',
        phone: '',
        role: 'member',
        isActive: true,
        permissions: {
          viewOverview: true,
          manageAccounts: false,
          manageTransactions: false,
          manageDiningWork: true,
          manageDiningFamily: false,
          viewDining: false,
          managePersonalHub: false,
          manageDebts: false,
          manageUsers: false,
          manageConfig: false
        }
      };
      this.modals.userEdit = true;
    },

    openEditUserModal(user) {
      this.editingUserId = user._id || user.id;
      this.userModalForm = {
        username: user.username,
        password: '',
        fullName: user.fullName || '',
        phone: user.phone || '',
        role: user.role || 'custom',
        isActive: user.isActive !== false,
        permissions: {
          viewOverview: user.permissions?.viewOverview !== false,
          manageAccounts: Boolean(user.permissions?.manageAccounts),
          manageTransactions: Boolean(user.permissions?.manageTransactions),
          manageDiningWork: user.permissions?.manageDiningWork !== false,
          manageDiningFamily: Boolean(user.permissions?.manageDiningFamily),
          viewDining: Boolean(user.permissions?.viewDining),
          managePersonalHub: Boolean(user.permissions?.managePersonalHub),
          manageDebts: Boolean(user.permissions?.manageDebts),
          manageUsers: Boolean(user.permissions?.manageUsers),
          manageConfig: Boolean(user.permissions?.manageConfig)
        }
      };
      this.modals.userEdit = true;
    },

    applyRolePreset(roleType) {
      this.userModalForm.role = roleType;
      const p = this.userModalForm.permissions;
      p.viewDining = false;
      if (roleType === 'admin') {
        p.viewOverview = true;
        p.manageAccounts = true;
        p.manageTransactions = true;
        p.manageDiningWork = true;
        p.manageDiningFamily = true;
        p.viewDining = true;
        p.managePersonalHub = true;
        p.manageDebts = true;
        p.manageUsers = true;
        p.manageConfig = true;
      } else if (roleType === 'manager') {
        p.viewOverview = true;
        p.manageAccounts = true;
        p.manageTransactions = true;
        p.manageDiningWork = true;
        p.manageDiningFamily = true;
        p.managePersonalHub = true;
        p.manageDebts = true;
        p.manageUsers = false;
        p.manageConfig = false;
      } else if (roleType === 'colleague') {
        p.viewOverview = false;
        p.manageAccounts = false;
        p.manageTransactions = false;
        p.manageDiningWork = true;
        p.manageDiningFamily = false;
        p.managePersonalHub = false;
        p.manageDebts = false;
        p.manageUsers = false;
        p.manageConfig = false;
      } else if (roleType === 'family') {
        p.viewOverview = false;
        p.manageAccounts = false;
        p.manageTransactions = false;
        p.manageDiningWork = false;
        p.manageDiningFamily = true;
        p.managePersonalHub = false;
        p.manageDebts = false;
        p.manageUsers = false;
        p.manageConfig = false;
      } else if (roleType === 'partner') {
        p.viewOverview = false;
        p.manageAccounts = false;
        p.manageTransactions = false;
        p.manageDiningWork = false;
        p.manageDiningFamily = true;
        p.managePersonalHub = true;
        p.manageDebts = false;
        p.manageUsers = false;
        p.manageConfig = false;
      } else if (roleType === 'guest') {
        p.viewOverview = false;
        p.manageAccounts = false;
        p.manageTransactions = false;
        p.manageDiningWork = false;
        p.manageDiningFamily = false;
        p.viewDining = true;
        p.managePersonalHub = false;
        p.manageDebts = false;
        p.manageUsers = false;
        p.manageConfig = false;
      } else if (roleType === 'viewer') {
        p.viewOverview = true;
        p.manageAccounts = false;
        p.manageTransactions = false;
        p.manageDiningWork = false;
        p.manageDiningFamily = false;
        p.managePersonalHub = false;
        p.manageDebts = false;
        p.manageUsers = false;
        p.manageConfig = false;
      }
    },

    async submitUserModal() {
      try {
        const payload = {
          fullName: this.userModalForm.fullName,
          phone: this.userModalForm.phone,
          role: this.userModalForm.role,
          isActive: this.userModalForm.isActive,
          permissions: this.userModalForm.permissions
        };

        if (!this.editingUserId) {
          if (!this.userModalForm.username.trim() || !this.userModalForm.fullName.trim()) {
            this.notify('Vui lòng nhập Tên đăng nhập và Họ tên cho người dùng mới');
            return;
          }
          payload.username = this.userModalForm.username.trim();
          payload.password = this.userModalForm.password.trim() || '12345678';

          const res = await this.authFetch('/api/admin/users', {
            method: 'POST',
            body: JSON.stringify(payload)
          });
          const data = await res.json();
          if (data.success) {
            this.notify(data.message || 'Đã tạo người dùng mới thành công (Mật khẩu mặc định: 12345678)');
            this.modals.userEdit = false;
            await this.fetchUsersList();
          } else {
            this.notify(data.error || 'Lỗi tạo người dùng');
          }
        } else {
          if (this.userModalForm.password.trim()) {
            payload.password = this.userModalForm.password.trim();
          }
          const res = await this.authFetch(`/api/admin/users/${this.editingUserId}`, {
            method: 'PUT',
            body: JSON.stringify(payload)
          });
          const data = await res.json();
          if (data.success) {
            this.notify(data.message || 'Đã cập nhật phân quyền người dùng thành công');
            this.modals.userEdit = false;
            if (this.currentUser && (this.currentUser.id === this.editingUserId || this.currentUser._id === this.editingUserId)) {
              this.currentUser.fullName = data.user.fullName;
              this.currentUser.role = data.user.role;
              this.currentUser.permissions = data.user.permissions;
            }
            await this.fetchUsersList();
          } else {
            this.notify(data.error || 'Lỗi cập nhật người dùng');
          }
        }
      } catch (err) {
        this.notify(err.message);
      }
    },

    async toggleUserStatus(u) {
      try {
        const nextStatus = !u.isActive;
        const res = await this.authFetch(`/api/admin/users/${u._id}`, {
          method: 'PUT',
          body: JSON.stringify({ isActive: nextStatus })
        });
        const data = await res.json();
        if (data.success) {
          u.isActive = nextStatus;
          this.notify(`Đã ${nextStatus ? 'mở khóa' : 'tạm khóa'} tài khoản ${u.fullName}`);
        } else {
          this.notify(data.error || 'Lỗi thay đổi trạng thái');
        }
      } catch (err) {
        this.notify(err.message);
      }
    },

    async deleteUser(u) {
      if (!confirm(`Bạn có chắc chắn muốn xóa tài khoản "${u.fullName}" (@${u.username})?`)) return;
      try {
        const res = await this.authFetch(`/api/admin/users/${u._id}`, {
          method: 'DELETE'
        });
        const data = await res.json();
        if (data.success) {
          this.notify(data.message || 'Đã xóa người dùng thành công');
          await this.fetchUsersList();
        } else {
          this.notify(data.error || 'Lỗi khi xóa người dùng');
        }
      } catch (err) {
        this.notify(err.message);
      }
    },

    // ==================== CHANGE PASSWORD METHODS ====================
    openChangePasswordModal() {
      this.changePasswordForm = {
        oldPassword: '',
        newPassword: '',
        confirmPassword: '',
        showOld: false,
        showNew: false,
        loading: false,
        error: ''
      };
      this.modals.changePassword = true;
    },

    async submitChangePassword() {
      if (!this.changePasswordForm.newPassword || this.changePasswordForm.newPassword.trim().length < 6) {
        this.changePasswordForm.error = 'Mật khẩu mới phải có tối thiểu 6 ký tự!';
        return;
      }
      if (this.changePasswordForm.newPassword !== this.changePasswordForm.confirmPassword) {
        this.changePasswordForm.error = 'Mật khẩu xác nhận không khớp nhau!';
        return;
      }
      this.changePasswordForm.loading = true;
      this.changePasswordForm.error = '';
      try {
        const res = await this.authFetch('/api/auth/change-password', {
          method: 'POST',
          body: JSON.stringify({
            oldPassword: this.changePasswordForm.oldPassword.trim(),
            newPassword: this.changePasswordForm.newPassword.trim()
          })
        });
        const data = await res.json();
        if (data.success) {
          if (this.currentUser) {
            this.currentUser.isDefaultPassword = false;
          }
          this.modals.changePassword = false;
          this.notify('🎉 Đổi mật khẩu thành công! Mật khẩu mới đã được lưu vào database.');
        } else {
          this.changePasswordForm.error = data.error || 'Lỗi khi đổi mật khẩu';
        }
      } catch (err) {
        this.changePasswordForm.error = err.message || 'Lỗi kết nối máy chủ';
      } finally {
        this.changePasswordForm.loading = false;
      }
    },

    // ==================== CORRECTION REQUESTS (YÊU CẦU CHỈNH SỬA SỔ QUỸ) ====================
    async fetchCorrectionRequests() {
      try {
        this.correctionRequests.loading = true;
        const res = await this.authFetch('/api/dining/requests');
        const data = await res.json();
        if (data.success) {
          this.correctionRequests.list = data.requests || [];
          this.correctionRequests.pendingCount = data.pendingCount || 0;
        }
      } catch (err) {
        console.error('Lỗi tải yêu cầu chỉnh sửa:', err);
      } finally {
        this.correctionRequests.loading = false;
      }
    },

    openNewCorrectionModal(category = 'work', targetTitle = '', amount = 0) {
      this.newCorrectionForm = {
        category: category || 'work',
        targetType: 'bill',
        targetTitle: targetTitle || '',
        amount: amount || '',
        reason: '',
        loading: false,
        error: ''
      };
      this.modals.correctionRequest = true;
    },

    async submitCorrectionRequest() {
      if (!this.newCorrectionForm.reason.trim()) {
        this.newCorrectionForm.error = 'Vui lòng nhập chi tiết sai sót hoặc nội dung cần chỉnh sửa!';
        return;
      }
      this.newCorrectionForm.loading = true;
      this.newCorrectionForm.error = '';
      try {
        const res = await this.authFetch('/api/dining/requests', {
          method: 'POST',
          body: JSON.stringify({
            category: this.newCorrectionForm.category,
            targetType: this.newCorrectionForm.targetType,
            targetTitle: this.newCorrectionForm.targetTitle,
            amount: this.newCorrectionForm.amount ? Number(this.newCorrectionForm.amount) : 0,
            reason: this.newCorrectionForm.reason
          })
        });
        const data = await res.json();
        if (data.success) {
          this.modals.correctionRequest = false;
          this.notify('📨 ' + (data.message || 'Đã gửi yêu cầu chỉnh sửa tới người quản lý!'));
          await this.fetchCorrectionRequests();
        } else {
          this.newCorrectionForm.error = data.message || 'Lỗi khi gửi yêu cầu';
        }
      } catch (err) {
        this.newCorrectionForm.error = err.message || 'Lỗi kết nối máy chủ';
      } finally {
        this.newCorrectionForm.loading = false;
      }
    },

    async updateCorrectionStatus(reqItem, status) {
      const isApproved = status === 'approved';
      const defaultNote = isApproved ? 'Đã kiểm tra và cập nhật sổ đúng thực tế' : 'Số liệu đã đối chiếu chính xác, không cần sửa đổi';
      const promptTitle = isApproved
        ? `Xác nhận DUYỆT yêu cầu báo sai của "${reqItem.creatorName}"?\nNhập ghi chú phản hồi người gửi (Tùy chọn):`
        : `Xác nhận TỪ CHỐI yêu cầu báo sai của "${reqItem.creatorName}"?\nNhập lý do từ chối phản hồi người gửi (Tùy chọn):`;

      const note = prompt(promptTitle, defaultNote);
      if (note === null) return;

      try {
        const res = await this.authFetch(`/api/dining/requests/${reqItem._id}/status`, {
          method: 'PATCH',
          body: JSON.stringify({ status, adminNote: note })
        });
        const data = await res.json();
        if (data.success) {
          reqItem.status = status;
          reqItem.adminNote = note;
          reqItem.handledBy = this.currentUser?.fullName || 'Quản lý';
          reqItem.handledAt = new Date().toISOString();
          this.notify(`✓ Đã ${isApproved ? 'duyệt' : 'từ chối'} yêu cầu của ${reqItem.creatorName}!`);
          await this.fetchCorrectionRequests();
        } else {
          alert('Lỗi: ' + (data.message || data.error));
        }
      } catch (err) {
        alert('Lỗi hệ thống: ' + err.message);
      }
    },

    async deleteCorrectionRequest(reqItem) {
      if (!confirm(`Xóa yêu cầu chỉnh sửa "${reqItem.targetTitle || reqItem.reason}"?`)) return;
      try {
        const res = await this.authFetch(`/api/dining/requests/${reqItem._id}`, {
          method: 'DELETE'
        });
        const data = await res.json();
        if (data.success) {
          this.notify('🗑️ ' + (data.message || 'Đã xóa yêu cầu!'));
          await this.fetchCorrectionRequests();
        } else {
          alert('Lỗi: ' + (data.message || data.error));
        }
      } catch (err) {
        alert('Lỗi hệ thống: ' + err.message);
      }
    },

    notify(msg) {
      this.toast.message = msg;
      this.toast.show = true;
      setTimeout(() => { this.toast.show = false; }, 3200);
    },

    formatVND(num) {
      if (num === undefined || num === null || isNaN(num)) return '0đ';
      return Math.round(num).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.') + 'đ';
    },

    parseVND(input) {
      if (input === null || input === undefined) return 0;
      let s = String(input).trim().toLowerCase();
      let multiplier = 1;
      if (s.endsWith('tr') || s.endsWith('m') || s.endsWith('triệu')) {
        multiplier = 1000000;
        s = s.replace(/(tr|m|triệu)/g, '').trim();
      } else if (s.endsWith('k') || s.endsWith('nghìn') || s.endsWith('ngàn')) {
        multiplier = 1000;
        s = s.replace(/(k|nghìn|ngàn)/g, '').trim();
      }
      s = s.replace(/[đ\s]/g, '');
      if (multiplier === 1) {
        s = s.replace(/[.,]/g, '');
      } else {
        s = s.replace(',', '.');
      }
      const val = parseFloat(s) * multiplier;
      return isNaN(val) ? 0 : Math.round(val);
    },

    formatDate(str) {
      if (!str) return '';
      try {
        if (typeof str === 'string') {
          const m = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
          if (m) {
            return `${m[3]}/${m[2]}/${m[1]}`;
          }
        }
        const d = (str instanceof Date) ? str : new Date(str);
        if (isNaN(d.getTime())) return String(str);
        const pad = (n) => String(n).padStart(2, '0');
        return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
      } catch (e) {
        return String(str);
      }
    },

    formatDateTime(str) {
      if (!str) return '';
      try {
        const d = new Date(str);
        if (isNaN(d.getTime())) return str;
        const pad = (n) => String(n).padStart(2, '0');
        return `${pad(d.getHours())}:${pad(d.getMinutes())} ${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
      } catch (e) {
        return str;
      }
    },

    // Current Dining Scope Data (Work vs Family vs Combined)
    get currentDiningData() {
      const d = this.dashboard.card4_dining;
      if (this.diningCategory === 'family' && d.family) return d.family;
      if (this.diningCategory === 'all' && d.combined) return d.combined;
      if (d.work) return d.work;
      return d;
    },

    get filteredMembers() {
      let list = [...(this.currentDiningData.members || [])];
      list.sort((a, b) => {
        const oA = getMemberSortIndex(a.name, a.group);
        const oB = getMemberSortIndex(b.name, b.group);
        if (oA !== oB) return oA - oB;
        return (a.name || '').localeCompare(b.name || '', 'vi');
      });
      if (this.memberFilter === 'surplus') return list.filter(m => !m.isOwner && m.currentBalance > 0);
      if (this.memberFilter === 'debt') return list.filter(m => !m.isOwner && m.currentBalance < 0);
      return list;
    },

    get diningTotalOpening() {
      return (this.filteredMembers || []).reduce((sum, m) => sum + (m.isOwner ? 0 : (m.openingBalance || 0)), 0);
    },
    get diningTotalTopups() {
      return (this.filteredMembers || []).reduce((sum, m) => sum + (m.topups || 0), 0);
    },
    get diningTotalBorrowed() {
      return (this.filteredMembers || []).reduce((sum, m) => sum + (m.borrowed || 0), 0);
    },
    get diningTotalEaten() {
      return (this.filteredMembers || []).reduce((sum, m) => sum + (m.eaten || 0), 0);
    },
    get diningTotalCurrentBalance() {
      return (this.filteredMembers || []).reduce((sum, m) => sum + (m.isOwner ? 0 : (m.currentBalance || 0)), 0);
    },

    // Danh sách thành viên xuất hiện ở cả 2 sổ (Ăn nhóm & Gia đình) - loại trừ Chủ sổ
    get dualGroupMembers() {
      const workMembers = (this.dashboard.card4_dining?.work?.members || []).filter(m => !m.isOwner && !isOwnerMemberClient(m));
      const familyMembers = (this.dashboard.card4_dining?.family?.members || []).filter(m => !m.isOwner && !isOwnerMemberClient(m));
      const result = [];
      workMembers.forEach(wm => {
        const norm = normalizeMemberName(wm.name);
        const fm = familyMembers.find(f => normalizeMemberName(f.name) === norm);
        if (fm) {
          result.push({
            name: wm.name,
            personKey: wm.personKey,
            workBalance: wm.currentBalance || 0,
            familyBalance: fm.currentBalance || 0,
            workMemberId: wm.id,
            familyMemberId: fm.id
          });
        }
      });
      return result;
    },

    isDualMember(name) {
      if (!name) return false;
      const norm = normalizeMemberName(name);
      return (this.dualGroupMembers || []).some(m => normalizeMemberName(m.name) === norm);
    },

    get selectedTransferMember() {
      const name = this.diningTransferForm.memberName;
      if (!name) return null;
      const norm = normalizeMemberName(name);
      return (this.dualGroupMembers || []).find(m => normalizeMemberName(m.name) === norm) || null;
    },

    get transferSourceBalance() {
      const m = this.selectedTransferMember;
      if (!m) return 0;
      return this.diningTransferForm.fromCategory === 'family' ? m.familyBalance : m.workBalance;
    },

    get transferTargetBalance() {
      const m = this.selectedTransferMember;
      if (!m) return 0;
      return this.diningTransferForm.toCategory === 'family' ? m.familyBalance : m.workBalance;
    },

    get filteredDebts() {
      const list = this.dashboard.allDebts || [];
      if (this.debtFilter === 'receivable') return list.filter(d => d.type === 'receivable');
      if (this.debtFilter === 'payable') return list.filter(d => d.type === 'payable');
      if (this.debtFilter === 'pending') return list.filter(d => d.status === 'pending');
      if (this.debtFilter === 'paid') return list.filter(d => d.status === 'paid');
      return list;
    },

    get filteredTransactions() {
      const list = this.dashboard.transactions || [];
      return list.filter(t => {
        if (this.txFilter.type !== 'all' && t.type !== this.txFilter.type) return false;
        if (this.txFilter.accountName !== 'all') {
          const acc = (this.txFilter.accountName || '').toLowerCase().trim();
          const matchFrom = (t.accountName || '').toLowerCase().trim() === acc;
          const matchTo = (t.toAccountName || '').toLowerCase().trim() === acc;
          if (!matchFrom && !matchTo) return false;
        }
        if (this.txFilter.hubRole !== 'all' && t.hubRole !== this.txFilter.hubRole) return false;
        return true;
      });
    },

    get totalIncomeTransactions() {
      return (this.filteredTransactions || [])
        .filter(t => t.type === 'income')
        .reduce((sum, t) => sum + (t.amount || 0), 0);
    },

    get totalExpenseTransactions() {
      return (this.filteredTransactions || [])
        .filter(t => t.type === 'expense')
        .reduce((sum, t) => sum + (t.amount || 0), 0);
    },

    get personalHub() {
      return this.dashboard.card4_personal_hub || {
        monthlyBudget: 6000000,
        savingsRate: 15,
        targetSavings: 900000,
        actualSavings: 0,
        savingsList: [],
        totalFixedBills: 0,
        paidFixedBills: 0,
        pendingFixedBills: 0,
        fixedBillsList: [],
        spendableFlexibleMonthly: 0,
        currentMonthFlexibleSpent: 0,
        remainingFlexibleMonthly: 0,
        weeklyLimit: 1500000,
        weeklySpent: 0,
        weeklyRemaining: 0,
        weeklyPercent: 0,
        allExpenses: []
      };
    },

    get fixedBills() {
      return this.personalHub.fixedBillsList || [];
    },

    getCurrentMonthKey() {
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date()).slice(0, 7);
    },

    getNextMonthKey(monthKey = this.getCurrentMonthKey()) {
      const [y, m] = String(monthKey || '').split('-').map(Number);
      if (!y || !m) return this.getCurrentMonthKey();
      const nextY = m === 12 ? y + 1 : y;
      const nextM = m === 12 ? 1 : m + 1;
      return `${nextY}-${String(nextM).padStart(2, '0')}`;
    },

    prevFixedBillMonth() {
      const [y, m] = String(this.selectedFixedBillMonth || this.getCurrentMonthKey()).split('-').map(Number);
      if (!y || !m) return;
      const prevY = m === 1 ? y - 1 : y;
      const prevM = m === 1 ? 12 : m - 1;
      this.selectedFixedBillMonth = `${prevY}-${String(prevM).padStart(2, '0')}`;
    },

    nextFixedBillMonth() {
      const [y, m] = String(this.selectedFixedBillMonth || this.getCurrentMonthKey()).split('-').map(Number);
      if (!y || !m) return;
      const nextY = m === 12 ? y + 1 : y;
      const nextM = m === 12 ? 1 : m + 1;
      this.selectedFixedBillMonth = `${nextY}-${String(nextM).padStart(2, '0')}`;
    },

    formatMonthLabel(monthKey = this.selectedFixedBillMonth) {
      const [y, m] = String(monthKey || '').split('-');
      if (!y || !m) return monthKey || '';
      return `Tháng ${m}/${y}`;
    },

    getBillMonthEntry(bill, monthKey = this.selectedFixedBillMonth) {
      const targetMk = monthKey || this.getCurrentMonthKey();
      if (!bill) {
        return { monthKey: targetMk, status: 'pending', amount: 0, paidDate: '', paidAccount: 'Vietcombank', deductFromAccount: true };
      }
      const history = Array.isArray(bill.monthlyHistory) ? bill.monthlyHistory : [];
      const entry = history.find(h => h.monthKey === targetMk);
      if (entry) return entry;

      if (bill.status === 'paid' && history.length === 0) {
        const legacyMk = (bill.paidDate && bill.paidDate.length >= 7) ? bill.paidDate.slice(0, 7) : this.getCurrentMonthKey();
        if (legacyMk === targetMk) {
          return {
            monthKey: targetMk,
            status: 'paid',
            amount: bill.amount,
            paidDate: bill.paidDate || '',
            paidAccount: bill.paidAccount || 'Vietcombank',
            deductFromAccount: bill.deductFromAccount !== false
          };
        }
      }
      return {
        monthKey: targetMk,
        status: 'pending',
        amount: bill.amount,
        paidDate: '',
        paidAccount: bill.paidAccount || 'Vietcombank',
        deductFromAccount: true
      };
    },

    isBillPaidInSelectedMonth(bill) {
      return this.getBillMonthEntry(bill, this.selectedFixedBillMonth).status === 'paid';
    },

    getBillPaidAccountInSelectedMonth(bill) {
      return this.getBillMonthEntry(bill, this.selectedFixedBillMonth).paidAccount || bill?.paidAccount || 'Vietcombank';
    },

    getBillPaidDateInSelectedMonth(bill) {
      return this.getBillMonthEntry(bill, this.selectedFixedBillMonth).paidDate || '';
    },

    getBillDueDateInSelectedMonth(bill) {
      const [y, m] = String(this.selectedFixedBillMonth || this.getCurrentMonthKey()).split('-');
      const day = String(bill?.dueDay || 5).padStart(2, '0');
      return `${day}/${m}/${y}`;
    },

    get fixedBillsPaidSelectedMonth() {
      return (this.fixedBills || [])
        .filter(b => this.isBillPaidInSelectedMonth(b))
        .reduce((sum, b) => sum + (Number(b.amount) || 0), 0);
    },

    get fixedBillsPendingSelectedMonth() {
      return (this.fixedBills || [])
        .filter(b => !this.isBillPaidInSelectedMonth(b))
        .reduce((sum, b) => sum + (Number(b.amount) || 0), 0);
    },

    get savingsList() {
      return this.personalHub.savingsList || [];
    },

    isTransactionWeeklyImpact(t) {
      if (!t || t.type !== 'expense') return false;
      if (t.impactsWeeklyLimit === false) return false;
      if (t.impactsWeeklyLimit === true) return true;
      if (t.hubRole === 'hub4_personal') {
        const isDebt = /trả nợ|công nợ|tiền xưởng|nhà cung cấp|tiết kiệm/i.test(t.title || '');
        const isLiving = /ăn uống|chi tiêu|sinh hoạt|ăn ngoài|cafe|cà phê|tiêu dùng/i.test(t.category || '');
        return isLiving && !isDebt;
      }
      return false;
    },

    get personalFlexibleExpenses() {
      return (this.dashboard.transactions || []).filter(t => t.hubRole === 'hub4_personal' && t.type === 'expense');
    },

    async fetchDashboard() {
      try {
        const res = await this.authFetch('/api/dashboard');
        const data = await res.json();
        if (data.success) {
          this.error = null;
          this.dashboard = data;
          if (data.currentUser) {
            this.currentUser = data.currentUser;
          }
          this.ensureValidActiveTab();
          this.configForm.weeklyLimit = data.config.weeklyLimit;
          if (data.card4_personal_hub) {
            this.personalConfigForm.hub4MonthlyBudget = data.card4_personal_hub.monthlyBudget || 6000000;
            this.personalConfigForm.savingsRate = data.card4_personal_hub.savingsRate || 15;
            this.personalConfigForm.weeklyLimit = data.card4_personal_hub.weeklyLimit || 1500000;
          }
          if (data.projectionHealth) {
            this.projectionHealth = data.projectionHealth;
          }
          if (this.selectedSupplierForHistory && data.supplierPot?.suppliers) {
            const freshSup = data.supplierPot.suppliers.find(
              s => String(s._id) === String(this.selectedSupplierForHistory._id) ||
                   this.normalizeKey(s.supplierName) === this.normalizeKey(this.selectedSupplierForHistory.supplierName)
            );
            if (freshSup) {
              this.selectedSupplierForHistory = freshSup;
            }
          }
          if (this.modals.memberStatement && this.selectedMemberStatement) {
            const targetGroup = this.selectedMemberStatement.group || this.diningCategory || 'work';
            const groupData = targetGroup === 'family'
              ? data.card4_dining?.family
              : (targetGroup === 'all' ? data.card4_dining?.combined : data.card4_dining?.work);
            const freshMember = (groupData?.members || []).find(
              m => String(m.id || m._id) === String(this.selectedMemberStatement.id || this.selectedMemberStatement._id) ||
                   this.normalizeKey(m.name) === this.normalizeKey(this.selectedMemberStatement.name)
            );
            if (freshMember) {
              const savedFilter = this.memberStatementFilter;
              this.openMemberStatement(freshMember);
              this.memberStatementFilter = savedFilter;
            }
          }
          this.fetchCorrectionRequests();
          this.fetchUpcomingTransactions();
        } else {
          this.error = data.error || 'Chưa thể kết nối tới cơ sở dữ liệu MongoDB Atlas.';
        }
      } catch (err) {
        console.error('Lỗi nạp dashboard:', err);
        this.error = err.message;
      } finally {
        this.loading = false;
      }
    },

    // ==================== 1. SỔ GIAO DỊCH THU / CHI / CHUYỂN KHOẢN (REQUEST 1) ====================
    openTransactionModal(tx = null, defaultCategory = null, defaultHub = null) {
      if (tx && typeof tx === 'object' && tx._id) {
        this.editingTransactionId = tx._id;
        this.transactionForm = {
          date: tx.date || new Date().toISOString().slice(0, 10),
          title: tx.title || '',
          amount: tx.amount || '',
          type: tx.type || 'expense',
          accountName: tx.accountName || 'Vietcombank',
          toAccountName: tx.toAccountName || '',
          category: tx.category || 'Chi tiêu',
          hubRole: tx.hubRole || 'hub4_personal',
          impactsWeeklyLimit: tx.impactsWeeklyLimit !== undefined ? Boolean(tx.impactsWeeklyLimit) : (tx.hubRole === 'hub4_personal' && tx.type === 'expense'),
          notes: tx.notes || ''
        };
      } else {
        this.editingTransactionId = null;
        const accList = this.dashboard.accounts.list || [];
        const defaultAccObj = accList.find(a => !a.isLockedVault) || accList[0];
        const defaultAcc = (defaultAccObj && defaultAccObj.name) || 'Vietcombank';
        const initialType = (typeof tx === 'string') ? tx : 'expense';
        const initialHub = defaultHub || (defaultAccObj && defaultAccObj.hubRole) || 'hub1_income';
        const initialCategory = defaultCategory || (
          initialType === 'income'
            ? 'Thu nhập / Hoa hồng'
            : (initialType === 'transfer'
              ? 'Chuyển khoản nội bộ'
              : (initialHub === 'hub4_personal' ? 'Ăn uống cá nhân' : 'Chi tiêu vận hành'))
        );
        this.transactionForm = {
          date: new Date().toISOString().slice(0, 10),
          title: '',
          amount: '',
          type: initialType,
          accountName: defaultAcc,
          toAccountName: '',
          category: initialCategory,
          hubRole: initialHub,
          impactsWeeklyLimit: initialType === 'expense' && initialHub === 'hub4_personal',
          notes: ''
        };
      }
      this.modals.transaction = true;
    },

    getAccountByName(name) {
      if (!name) return null;
      return (this.dashboard.accounts?.list || []).find(a => a.name === name) || null;
    },

    isNonPersonalSpendTitle(title) {
      if (!title) return false;
      return /(^|\s)(nợ|no)\s|mượn|muon|cho vay|trả nợ|tra no|chuyển quỹ|chuyen quy|chi tiền cty|chi tien cty|hoa hồng|hoa hong|nạp quỹ|nap quy|tiền hàng|tien hang|ncc|xưởng|xuong|tiết kiệm|tiet kiem|lương|luong/i.test(String(title));
    },

    get isTxWithdrawingLockedVault() {
      const t = this.transactionForm?.type;
      if (t !== 'expense' && t !== 'transfer') return false;
      const acc = this.getAccountByName(this.transactionForm?.accountName);
      return Boolean(acc && acc.isLockedVault);
    },

    get txSmartHint() {
      if (this.transactionForm?.type === 'expense' && this.isNonPersonalSpendTitle(this.transactionForm?.title)) {
        return '💡 Phát hiện khoản vay/mượn/nợ/công ty — đã tự tắt "Trừ Hạn Mức Tuần" để không làm lệch hạn mức chi tiêu!';
      }
      return '';
    },

    onTxTypeChange(newType) {
      this.transactionForm.type = newType;
      const autoCats = ['', 'Ăn uống cá nhân', 'Chi tiêu vận hành', 'Thu nhập / Hoa hồng', 'Chuyển khoản nội bộ', 'Chi tiêu'];
      if (autoCats.includes(this.transactionForm.category || '')) {
        if (newType === 'income') this.transactionForm.category = 'Thu nhập / Hoa hồng';
        else if (newType === 'transfer') this.transactionForm.category = 'Chuyển khoản nội bộ';
        else this.transactionForm.category = (this.transactionForm.hubRole === 'hub4_personal') ? 'Ăn uống cá nhân' : 'Chi tiêu vận hành';
      }
      if (newType !== 'expense') {
        this.transactionForm.impactsWeeklyLimit = false;
      } else {
        this.transactionForm.impactsWeeklyLimit = (
          this.transactionForm.hubRole === 'hub4_personal' &&
          !this.isNonPersonalSpendTitle(this.transactionForm.title)
        );
      }
    },

    onTxAccountChange() {
      if (this.editingTransactionId) return;
      const acc = this.getAccountByName(this.transactionForm.accountName);
      if (acc && acc.hubRole) {
        this.transactionForm.hubRole = acc.hubRole;
        const autoCats = ['', 'Ăn uống cá nhân', 'Chi tiêu vận hành', 'Chi tiêu'];
        if (this.transactionForm.type === 'expense' && autoCats.includes(this.transactionForm.category || '')) {
          this.transactionForm.category = acc.hubRole === 'hub4_personal' ? 'Ăn uống cá nhân' : 'Chi tiêu vận hành';
        }
        this.transactionForm.impactsWeeklyLimit = (
          this.transactionForm.type === 'expense' &&
          acc.hubRole === 'hub4_personal' &&
          !this.isNonPersonalSpendTitle(this.transactionForm.title)
        );
      }
    },

    onTxTitleInput() {
      if (this.editingTransactionId) return;
      if (this.transactionForm.type === 'expense' && this.isNonPersonalSpendTitle(this.transactionForm.title)) {
        this.transactionForm.impactsWeeklyLimit = false;
      }
    },

    copyTransaction(tx) {
      this.editingTransactionId = null;
      this.transactionForm = {
        date: new Date().toISOString().slice(0, 10),
        title: tx.title ? tx.title + ' (Bản sao)' : '',
        amount: tx.amount,
        type: tx.type || 'expense',
        accountName: tx.accountName || 'Vietcombank',
        toAccountName: tx.toAccountName || '',
        category: tx.category || 'Chi tiêu',
        hubRole: tx.hubRole || 'hub4_personal',
        impactsWeeklyLimit: tx.impactsWeeklyLimit !== undefined ? Boolean(tx.impactsWeeklyLimit) : (tx.hubRole === 'hub4_personal' && tx.type === 'expense'),
        notes: tx.notes || ''
      };
      this.modals.transaction = true;
      this.notify('📋 Đã sao chép giao dịch!');
    },

    async submitTransaction() {
      try {
        if (this.transactionForm.type !== 'expense' || this.transactionForm.hubRole !== 'hub4_personal') {
          this.transactionForm.impactsWeeklyLimit = false;
        }

        // Phanh an toàn khi rút / chuyển tiền RA khỏi Két Đóng Băng (Không Tiêu)
        if (this.isTxWithdrawingLockedVault) {
          const ok = confirm(
            `🔒 CẢNH BÁO KÉT ĐÓNG BĂNG!\n\nBạn đang rút/chuyển ${this.formatVND(this.transactionForm.amount || 0)} RA khỏi tài khoản "${this.transactionForm.accountName}" (được đánh dấu là Két Đóng Băng — Không tiêu).\n\nBạn có chắc chắn muốn thực hiện giao dịch này không?`
          );
          if (!ok) return;
        }

        const url = this.editingTransactionId ? `/api/transactions/${this.editingTransactionId}` : '/api/transactions';
        const method = this.editingTransactionId ? 'PUT' : 'POST';

        const res = await this.authFetch(url, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(this.transactionForm)
        });
        const data = await res.json();
        if (data.success) {
          this.notify(this.editingTransactionId ? '✓ Đã cập nhật giao dịch & số dư ngân hàng!' : '✓ Đã lưu giao dịch & cập nhật số dư ngân hàng!');
          this.modals.transaction = false;
          this.fetchDashboard();
        } else {
          alert('Lỗi: ' + (data.message || data.error));
        }
      } catch (err) {
        alert('Lỗi hệ thống: ' + err.message);
      }
    },

    async deleteTransaction(id, title) {
      if (!confirm(`Xóa giao dịch "${title}"?\nSố dư tài khoản ngân hàng liên quan sẽ được tự động hoàn tác.`)) return;
      try {
        const res = await this.authFetch(`/api/transactions/${id}`, { method: 'DELETE' });
        const data = await res.json();
        if (data.success) {
          this.notify('🗑️ Đã xóa giao dịch & hoàn lại số dư!');
          this.fetchDashboard();
        } else {
          alert('Lỗi: ' + (data.message || data.error));
        }
      } catch (err) {
        alert('Lỗi hệ thống: ' + err.message);
      }
    },

    // Xóa bất kỳ giao dịch nào từ Unified Transaction Feed (tự động điều hướng đúng sổ dữ liệu)
    async deleteUnifiedTransaction(t) {
      if (!t) return;
      const src = t.source || 'direct';
      const id = t.sourceId || t._id;
      const title = t.title || 'giao dịch';

      if (src === 'dining_ledger' || src === 'dining_bill') {
        return this.deleteDiningBill(id, title);
      }
      if (src === 'dining_settlement') {
        return this.deleteSettlement(id, title);
      }
      if (src === 'personal_expense') {
        if (t.monthKey) {
          const bill = (this.fixedBills || []).find(b => String(b._id || b.id) === String(id));
          if (bill) {
            if (!confirm(`Hoàn tác trạng thái thanh toán của "${title}"?\nSố tiền sẽ được hoàn lại vào tài khoản ${t.accountName} và hóa đơn kỳ ${t.monthKey} trở về Chờ Thanh Toán.`)) return;
            const res = await this.authFetch(`/api/personal/expense/${id}/toggle`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ monthKey: t.monthKey, paidAccount: t.accountName })
            });
            const data = await res.json();
            if (data.success) {
              this.notify(`↩️ Đã hoàn tác "${title}" về Chờ Thanh Toán!`);
              await this.fetchDashboard();
              await this.fetchUpcomingTransactions();
              await this.fetchProjectionHealth();
            }
            return;
          }
        }
        return this.deletePersonalExpense(id, title);
      }
      return this.deleteTransaction(id, title);
    },

    // ==================== 2. TÀI KHOẢN NGÂN HÀNG & TIỀN MẶT (CRUD) ====================
    openAccountModal(acc = null) {
      if (acc) {
        this.editingAccountId = acc._id;
        this.accountForm = {
          name: acc.name,
          type: acc.type || 'bank',
          balance: acc.balance,
          accountNumber: acc.accountNumber || '',
          hubRole: acc.hubRole || 'hub1_income',
          isLockedVault: Boolean(acc.isLockedVault),
          note: acc.note || ''
        };
      } else {
        this.editingAccountId = null;
        this.accountForm = {
          name: '',
          type: 'bank',
          balance: '',
          accountNumber: '',
          hubRole: 'hub1_income',
          isLockedVault: false,
          note: ''
        };
      }
      this.modals.account = true;
    },

    async submitAccount() {
      try {
        const url = this.editingAccountId ? `/api/accounts/${this.editingAccountId}` : '/api/accounts';
        const method = this.editingAccountId ? 'PUT' : 'POST';

        const res = await this.authFetch(url, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(this.accountForm)
        });
        const data = await res.json();
        if (data.success) {
          this.notify(this.editingAccountId ? '✓ Đã cập nhật tài khoản!' : '✓ Đã thêm tài khoản mới!');
          this.modals.account = false;
          this.fetchDashboard();
        } else {
          alert('Lỗi: ' + (data.message || data.error));
        }
      } catch (err) {
        alert('Lỗi: ' + err.message);
      }
    },

    async quickUpdateBalance(acc) {
      const input = prompt(`Cập nhật số tiền thực tế cho ${acc.name}:`, acc.balance);
      if (input === null) return;
      const newBal = parseFloat(input.replace(/[^\d.-]/g, ''));
      if (isNaN(newBal)) {
        alert('Vui lòng nhập số hợp lệ!');
        return;
      }
      try {
        const res = await this.authFetch(`/api/accounts/${acc._id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ balance: newBal })
        });
        const data = await res.json();
        if (data.success) {
          this.notify(`✓ Đã cập nhật ${acc.name}: ${this.formatVND(newBal)}`);
          this.fetchDashboard();
        }
      } catch (err) {
        alert('Lỗi: ' + err.message);
      }
    },

    async deleteAccount(id, name) {
      if (!confirm(`Xóa tài khoản/ví "${name}"?`)) return;
      try {
        const res = await this.authFetch(`/api/accounts/${id}`, { method: 'DELETE' });
        const data = await res.json();
        if (data.success) {
          this.notify(`🗑️ Đã xóa ${name}!`);
          this.fetchDashboard();
        }
      } catch (err) {
        alert('Lỗi: ' + err.message);
      }
    },

    // ==================== 3. HŨ TIỀN HÀNG NỢ TỪNG NCC (CRUD) ====================
    openSupplierModal(sup = null) {
      if (sup) {
        this.editingSupplierId = sup._id;
        this.supplierForm = {
          supplierName: sup.supplierName,
          remainingAmount: sup.remainingAmount,
          dueDate: sup.dueDate ? new Date(sup.dueDate).toISOString().slice(0, 10) : '',
          phone: sup.phone || '',
          bankInfo: sup.bankInfo || '',
          notes: sup.notes || ''
        };
      } else {
        this.editingSupplierId = null;
        this.supplierForm = {
          supplierName: '',
          remainingAmount: '',
          dueDate: '',
          phone: '',
          bankInfo: '',
          notes: ''
        };
      }
      this.formData = this.supplierForm;
      this.modals.supplier = true;
    },

    async submitSupplier() {
      try {
        const url = this.editingSupplierId ? `/api/supplier-debts/${this.editingSupplierId}` : '/api/supplier-debts';
        const method = this.editingSupplierId ? 'PUT' : 'POST';

        const res = await this.authFetch(url, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(this.supplierForm)
        });
        const data = await res.json();
        if (data.success) {
          this.notify(this.editingSupplierId ? '✓ Đã cập nhật nhà cung cấp!' : '✓ Đã thêm nhà cung cấp mới!');
          this.modals.supplier = false;
          this.fetchDashboard();
        } else {
          alert('Lỗi: ' + (data.message || data.error));
        }
      } catch (err) {
        alert('Lỗi: ' + err.message);
      }
    },

    paySupplierPrompt(sup) {
      if (!sup) return;
      const defaultAcc = (this.dashboard?.accounts?.list && this.dashboard.accounts.list[0]?.name) || 'Vietcombank';
      this.supplierPaymentModal = {
        mode: 'pay',
        supplierId: sup._id,
        supplierName: sup.supplierName || '',
        paymentId: '',
        remainingAmount: Number(sup.remainingAmount) || 0,
        amount: Number(sup.remainingAmount) || 0,
        accountName: defaultAcc,
        deductFromAccount: true,
        date: new Date().toISOString().slice(0, 10),
        note: '',
        loading: false
      };
      this.modals.supplierPayment = true;
    },

    openSyncSupplierPaymentModal(sup, payment) {
      if (!sup || !payment) return;
      const defaultAcc = payment.accountName || (this.dashboard?.accounts?.list && this.dashboard.accounts.list[0]?.name) || 'Vietcombank';
      this.supplierPaymentModal = {
        mode: 'sync_payment',
        supplierId: sup._id,
        supplierName: sup.supplierName || '',
        paymentId: payment._id,
        remainingAmount: Number(sup.remainingAmount) || 0,
        amount: Number(payment.amount) || 0,
        accountName: defaultAcc,
        deductFromAccount: true,
        date: payment.date || new Date().toISOString().slice(0, 10),
        note: (payment.note && !payment.note.includes('bấm "Chọn Ngân Hàng"')) ? payment.note : '',
        loading: false
      };
      this.modals.supplierPayment = true;
    },

    batchPayAllSuppliers() {
      const totalAmt = Number(this.dashboard?.supplierPot?.totalAmount) || 0;
      if (totalAmt <= 0) {
        alert('Hiện không có khoản nợ nhà cung cấp nào cần thanh toán!');
        return;
      }
      const defaultAcc = (this.dashboard?.accounts?.list && this.dashboard.accounts.list[0]?.name) || 'Vietcombank';
      this.supplierPaymentModal = {
        mode: 'batch_all',
        supplierId: '',
        supplierName: 'Tất cả nhà cung cấp',
        paymentId: '',
        remainingAmount: totalAmt,
        amount: totalAmt,
        accountName: defaultAcc,
        deductFromAccount: true,
        date: new Date().toISOString().slice(0, 10),
        note: 'Tất toán gom toàn bộ NCC',
        loading: false
      };
      this.modals.supplierPayment = true;
    },

    async confirmSupplierPayment() {
      if (this.supplierPaymentModal.loading) return;
      const modal = this.supplierPaymentModal;
      const payAmount = this.parseVND(modal.amount);

      if (modal.mode === 'pay' && payAmount <= 0) {
        alert('Vui lòng nhập số tiền trả nợ hợp lệ lớn hơn 0đ!');
        return;
      }
      if (modal.deductFromAccount && !modal.accountName) {
        alert('Vui lòng chọn tài khoản ngân hàng để trừ tiền!');
        return;
      }

      modal.loading = true;
      try {
        let res;
        if (modal.mode === 'batch_all') {
          res = await this.authFetch('/api/supplier-debts/batch-pay-all', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              accountName: modal.accountName,
              deductFromAccount: modal.deductFromAccount,
              date: modal.date,
              note: modal.note
            })
          });
        } else if (modal.mode === 'sync_payment') {
          res = await this.authFetch(`/api/supplier-debts/${modal.supplierId}/payments/${modal.paymentId}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              accountName: modal.accountName,
              deductFromAccount: modal.deductFromAccount,
              date: modal.date,
              note: modal.note
            })
          });
        } else {
          res = await this.authFetch(`/api/supplier-debts/${modal.supplierId}/pay`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              amount: payAmount,
              accountName: modal.accountName,
              deductFromAccount: modal.deductFromAccount,
              date: modal.date,
              note: modal.note
            })
          });
        }

        const data = await res.json();
        if (data.success) {
          this.modals.supplierPayment = false;
          if (modal.mode === 'batch_all') {
            this.notify('🎉 Đã thanh toán gom toàn bộ NCC & đồng bộ Sổ Giao Dịch!');
          } else if (modal.mode === 'sync_payment') {
            this.notify(`✓ Đã cập nhật ngân hàng ${modal.accountName} & ghi vào Sổ Giao Dịch Tổng!`);
          } else {
            this.notify(`✓ Đã trả nợ ${this.formatVND(payAmount)} cho ${modal.supplierName}${modal.deductFromAccount ? ' (Trừ ' + modal.accountName + ')' : ''}!`);
          }
          await this.fetchDashboard();
        } else {
          alert('Lỗi: ' + (data.message || data.error));
        }
      } catch (err) {
        alert('Lỗi: ' + err.message);
      } finally {
        modal.loading = false;
      }
    },

    async deleteSupplierPayment(sup, payment) {
      if (!sup || !payment) return;
      if (!confirm(`Hoàn tác khoản trả nợ ${this.formatVND(payment.amount)} cho "${sup.supplierName}"?\n(Số dư nợ NCC sẽ được cộng lại${payment.deductFromAccount && payment.accountName ? ' và hoàn tiền về tài khoản ' + payment.accountName : ''})`)) return;
      try {
        const res = await this.authFetch(`/api/supplier-debts/${sup._id}/payments/${payment._id}`, {
          method: 'DELETE'
        });
        const data = await res.json();
        if (data.success) {
          this.notify('↩️ Đã hoàn tác khoản trả nợ NCC!');
          await this.fetchDashboard();
        } else {
          alert('Lỗi: ' + (data.message || data.error));
        }
      } catch (err) {
        alert('Lỗi: ' + err.message);
      }
    },

    async deleteSupplier(id, name) {
      if (!confirm(`Xóa NCC "${name}"?`)) return;
      try {
        const res = await this.authFetch(`/api/supplier-debts/${id}`, { method: 'DELETE' });
        const data = await res.json();
        if (data.success) {
          this.notify(`🗑️ Đã xóa NCC ${name}!`);
          this.fetchDashboard();
        }
      } catch (err) {
        alert('Lỗi: ' + err.message);
      }
    },

    openSupplierHistoryModal(sup) {
      this.selectedSupplierForHistory = sup;
      this.modals.supplierHistory = true;
    },

    normalizeKey(str) {
      if (!str) return '';
      return String(str).trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ');
    },

    getSupplierPayments(sup) {
      if (!sup || !Array.isArray(sup.paymentHistory)) return [];
      return [...sup.paymentHistory].sort((a, b) => {
        const dateCmp = String(b.date || '').localeCompare(String(a.date || ''));
        if (dateCmp !== 0) return dateCmp;
        return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
      });
    },

    getSupplierHistoryCount(sup) {
      return this.getSupplierOrders(sup).length + this.getSupplierPayments(sup).length;
    },

    getSupplierOrders(sup) {
      if (!sup || !this.dashboard?.allOrders) return [];
      const supKey = this.normalizeKey(sup.supplierName);
      return (this.dashboard.allOrders || []).filter(o => {
        const oKey = this.normalizeKey(o.supplierName || o.supplierKey || '');
        return oKey && (oKey === supKey || oKey.includes(supKey) || supKey.includes(oKey));
      });
    },

    getSupplierOrdersSummary(sup) {
      const orders = this.getSupplierOrders(sup);
      const unpaid = orders.filter(o => !o.supplierPaid && (Number(o.costPrice) || 0) > 0);
      const paid = orders.filter(o => o.supplierPaid);
      const totalCost = orders.reduce((sum, o) => sum + (Number(o.costPrice) || 0), 0);
      const totalUnpaidCost = unpaid.reduce((sum, o) => sum + (Number(o.costPrice) || 0), 0);
      const totalPaidCost = paid.reduce((sum, o) => sum + (Number(o.costPrice) || 0), 0);

      return {
        totalOrders: orders.length,
        totalCost,
        unpaidCount: unpaid.length,
        totalUnpaidCost,
        paidCount: paid.length,
        totalPaidCost
      };
    },

    createOrderForSupplier(sup) {
      this.openServiceOrderModal();
      if (sup) {
        this.serviceOrderForm.supplierName = sup.supplierName;
        this.serviceOrderForm.supplierPaid = false;
      }
      this.modals.supplierHistory = false;
    },

    // ==================== 3B. ĐƠN DỊCH VỤ / BÁN HÀNG, DANH MỤC KHÁCH HÀNG & BẢNG CÔNG NỢ KHÁCH ====================
    get customerDirectory() {
      if (Array.isArray(this.dashboard?.allCustomers) && this.dashboard.allCustomers.length > 0) {
        return this.dashboard.allCustomers;
      }
      // Fallback gom trực tiếp từ allOrders nếu backend chưa trả allCustomers
      const map = new Map();
      (this.dashboard?.allOrders || []).forEach(o => {
        const rawName = String(o.customerName || '').trim();
        const key = this.normalizeKey(o.customerKey || rawName);
        if (!key) return;
        if (!map.has(key)) {
          map.set(key, {
            _id: null,
            isSaved: false,
            customerKey: key,
            customerName: rawName,
            phone: '',
            note: '',
            totalOrders: 0,
            unpaidOrdersCount: 0,
            paidOrdersCount: 0,
            totalSaleAmount: 0,
            unpaidAmount: 0,
            paidAmount: 0,
            totalCostAmount: 0,
            totalProfit: 0,
            lastOrderDate: ''
          });
        }
        const entry = map.get(key);
        const sale = Number(o.salePrice) || 0;
        const cost = Number(o.costPrice) || 0;
        entry.totalOrders += 1;
        entry.totalSaleAmount += sale;
        entry.totalCostAmount += cost;
        entry.totalProfit += (sale - cost);
        if (o.customerPaid) {
          entry.paidOrdersCount += 1;
          entry.paidAmount += sale;
        } else {
          entry.unpaidOrdersCount += 1;
          entry.unpaidAmount += sale;
        }
        if (o.date && (!entry.lastOrderDate || o.date > entry.lastOrderDate)) {
          entry.lastOrderDate = o.date;
        }
      });
      return Array.from(map.values()).sort((a, b) => {
        if (b.unpaidAmount !== a.unpaidAmount) return b.unpaidAmount - a.unpaidAmount;
        if (b.totalOrders !== a.totalOrders) return b.totalOrders - a.totalOrders;
        return a.customerName.localeCompare(b.customerName, 'vi');
      });
    },

    get matchedOrderCustomer() {
      const key = this.normalizeKey(this.serviceOrderForm.customerName);
      if (!key) return null;
      return this.customerDirectory.find(c => c.customerKey === key) || null;
    },

    get orderCustomerSuggestions() {
      if (!this.orderCustomerIsNew) return [];
      const raw = (this.serviceOrderForm.customerName || '').trim();
      const key = this.normalizeKey(raw);
      if (!key) return [];
      const list = this.customerDirectory || [];
      return list
        .filter(c => c.customerKey.includes(key) && c.customerKey !== key)
        .slice(0, 5);
    },

    selectExistingCustomerForOrder(name) {
      if (!name) return;
      this.serviceOrderForm.customerName = name;
      this.orderCustomerIsNew = false;
    },

    switchToNewOrderCustomer() {
      this.orderCustomerIsNew = true;
      this.serviceOrderForm.customerName = '';
      this.$nextTick(() => {
        if (this.$refs.orderCustomerInput) this.$refs.orderCustomerInput.focus();
      });
    },

    appendOrderServiceHint(hint) {
      const cur = (this.serviceOrderForm.serviceName || '').trim();
      if (!cur) {
        this.serviceOrderForm.serviceName = hint;
      } else if (!cur.toLowerCase().includes(hint.toLowerCase())) {
        this.serviceOrderForm.serviceName = `${cur} - ${hint}`;
      }
    },

    openCustomerDebtModal(customerKey = '') {
      const list = this.customerDirectory || [];
      let targetKey = customerKey;
      if (!targetKey && list.length > 0) {
        const firstUnpaid = list.find(c => (c.unpaidAmount || 0) > 0);
        targetKey = (firstUnpaid || list[0]).customerKey;
      }
      this.customerDebtModal = {
        customerKey: targetKey || '',
        filter: 'unpaid',
        selectedOrderIds: []
      };
      this.modals.customerDebt = true;
    },

    get selectedCustomerDebtInfo() {
      const key = this.customerDebtModal?.customerKey;
      if (!key) return null;
      return this.customerDirectory.find(c => c.customerKey === key) || null;
    },

    get selectedCustomerAllOrders() {
      const key = this.customerDebtModal?.customerKey;
      if (!key) return [];
      return (this.dashboard?.allOrders || [])
        .filter(o => this.normalizeKey(o.customerKey || o.customerName) === key)
        .sort((a, b) => {
          const cmp = String(a.date || '').localeCompare(String(b.date || ''));
          if (cmp !== 0) return cmp;
          return new Date(a.createdAt || 0) - new Date(b.createdAt || 0);
        });
    },

    get selectedCustomerStatementOrders() {
      const orders = this.selectedCustomerAllOrders;
      const mode = this.customerDebtModal?.filter || 'unpaid';
      if (mode === 'unpaid') return orders.filter(o => !o.customerPaid);
      if (mode === 'paid') return orders.filter(o => o.customerPaid);
      return orders;
    },

    get selectedCustomerStatementTotal() {
      return this.selectedCustomerStatementOrders.reduce((s, o) => s + (Number(o.salePrice) || 0), 0);
    },

    isCustomerStatementOrderSelected(id) {
      return (this.customerDebtModal.selectedOrderIds || []).includes(String(id));
    },

    toggleCustomerStatementOrder(id) {
      const strId = String(id);
      const arr = this.customerDebtModal.selectedOrderIds || [];
      const idx = arr.indexOf(strId);
      if (idx === -1) arr.push(strId);
      else arr.splice(idx, 1);
    },

    areAllCustomerStatementUnpaidSelected() {
      const unpaid = this.selectedCustomerStatementOrders.filter(o => !o.customerPaid);
      if (unpaid.length === 0) return false;
      return unpaid.every(o => (this.customerDebtModal.selectedOrderIds || []).includes(String(o._id)));
    },

    toggleAllCustomerStatementOrders() {
      const unpaid = this.selectedCustomerStatementOrders.filter(o => !o.customerPaid);
      if (this.areAllCustomerStatementUnpaidSelected()) {
        this.customerDebtModal.selectedOrderIds = [];
      } else {
        this.customerDebtModal.selectedOrderIds = unpaid.map(o => String(o._id));
      }
    },

    settleCustomerDebtOrders(onlyChecked = false) {
      const allUnpaid = this.selectedCustomerAllOrders.filter(o => !o.customerPaid);
      const checkedSet = new Set((this.customerDebtModal.selectedOrderIds || []).map(String));
      const targetOrders = (onlyChecked && checkedSet.size > 0)
        ? allUnpaid.filter(o => checkedSet.has(String(o._id)))
        : allUnpaid;
      if (targetOrders.length === 0) {
        alert('Khách hàng này không còn đơn nào chưa thanh toán!');
        return;
      }
      this.openOrderSettlementModal(targetOrders.map(o => String(o._id)), 'customer_paid');
    },

    createOrderForSelectedCustomer() {
      const info = this.selectedCustomerDebtInfo;
      this.modals.customerDebt = false;
      this.openServiceOrderModal(null, info ? info.customerName : '');
    },

    async copyCustomerDebtStatement() {
      const info = this.selectedCustomerDebtInfo;
      if (!info) return;
      const orders = this.selectedCustomerStatementOrders;
      const mode = this.customerDebtModal.filter;
      const modeLabel = mode === 'unpaid' ? 'CÔNG NỢ CHƯA THANH TOÁN' : (mode === 'paid' ? 'ĐƠN ĐÃ THANH TOÁN' : 'TỔNG HỢP TẤT CẢ ĐƠN HÀNG');
      const today = this.formatDate(new Date().toISOString().slice(0, 10));
      const lines = [
        `📋 BẢNG ${modeLabel}`,
        `Khách hàng: ${info.customerName}`,
        `Ngày đối chiếu: ${today}`,
        `────────────────────────`
      ];
      if (orders.length === 0) {
        lines.push('(Không có đơn hàng nào trong mục này)');
      } else {
        orders.forEach((o, idx) => {
          const orderTitle = o.serviceName || o.serviceType || 'Đơn hàng';
          const statusTag = mode === 'all' ? (o.customerPaid ? ' [Đã TT]' : ' [Chưa TT]') : '';
          const noteTag = o.note ? ` (${o.note})` : '';
          lines.push(`${idx + 1}. ${this.formatDate(o.date)} | ${orderTitle}${noteTag} | ${this.formatVND(o.salePrice)}${statusTag}`);
        });
      }
      lines.push(`────────────────────────`);
      const total = orders.reduce((s, o) => s + (Number(o.salePrice) || 0), 0);
      if (mode === 'unpaid') {
        lines.push(`💰 TỔNG CỘNG CẦN THANH TOÁN (${orders.length} đơn): ${this.formatVND(total)}`);
      } else if (mode === 'paid') {
        lines.push(`✅ TỔNG ĐÃ THANH TOÁN (${orders.length} đơn): ${this.formatVND(total)}`);
      } else {
        lines.push(`📊 Tổng giá trị (${orders.length} đơn): ${this.formatVND(total)}`);
        lines.push(`✅ Đã thanh toán: ${this.formatVND(info.paidAmount)}`);
        lines.push(`💰 CÒN NỢ CẦN THANH TOÁN: ${this.formatVND(info.unpaidAmount)}`);
      }
      const text = lines.join('\n');
      try {
        await navigator.clipboard.writeText(text);
        this.notify('📋 Đã copy Bảng Công Nợ của ' + info.customerName + ' (dán gửi Zalo ngay)!');
      } catch (err) {
        prompt('Copy bảng công nợ bên dưới:', text);
      }
    },

    openServiceOrderModal(order = null, prefillCustomerName = '') {
      const defaultAcc = (this.dashboard?.accounts?.list && this.dashboard.accounts.list.find(a => !a.isLockedVault)?.name) || '';
      const hasCustomers = (this.customerDirectory || []).length > 0;
      if (order) {
        this.serviceOrderForm = {
          _id: order._id,
          customerName: order.customerName || '',
          serviceName: order.serviceName || '',
          salePrice: order.salePrice || '',
          costPrice: order.costPrice || '',
          supplierName: order.supplierName || '',
          customerPaid: Boolean(order.customerPaid),
          supplierPaid: Boolean(order.supplierPaid),
          receivedAccount: order.receivedAccount || (order.customerPaid ? '' : defaultAcc),
          supplierPaidAccount: order.supplierPaidAccount || (order.supplierPaid ? '' : defaultAcc),
          syncCustomerAccount: order.customerPaid ? Boolean(order.customerAccountSynced) : true,
          syncSupplierAccount: order.supplierPaid ? Boolean(order.supplierAccountSynced) : true,
          date: order.date || new Date().toISOString().slice(0, 10),
          note: order.note || ''
        };
        this.orderCustomerIsNew = !hasCustomers;
      } else {
        this.serviceOrderForm = {
          _id: null,
          customerName: prefillCustomerName || '',
          serviceName: '',
          salePrice: '',
          costPrice: '',
          supplierName: '',
          customerPaid: false,
          supplierPaid: false,
          receivedAccount: defaultAcc,
          supplierPaidAccount: defaultAcc,
          syncCustomerAccount: true,
          syncSupplierAccount: true,
          date: new Date().toISOString().slice(0, 10),
          note: ''
        };
        this.orderCustomerIsNew = !hasCustomers;
      }
      this.modals.service = true;
    },

    async saveServiceOrder() {
      if (!this.serviceOrderForm.customerName || !this.serviceOrderForm.customerName.trim()) {
        alert('Vui lòng chọn hoặc nhập tên khách hàng đặt đơn!');
        return;
      }
      const saleAmt = this.parseVND(this.serviceOrderForm.salePrice);
      if (saleAmt <= 0) {
        alert('Vui lòng nhập giá bán thu khách hợp lệ (> 0đ)!');
        return;
      }
      const costAmt = this.parseVND(this.serviceOrderForm.costPrice);
      const isNewCustomer = !this.matchedOrderCustomer;

      const payload = {
        customerName: this.serviceOrderForm.customerName.trim(),
        serviceName: (this.serviceOrderForm.serviceName || '').trim(),
        salePrice: saleAmt,
        costPrice: costAmt,
        supplierName: (this.serviceOrderForm.supplierName || '').trim(),
        customerPaid: Boolean(this.serviceOrderForm.customerPaid),
        supplierPaid: Boolean(this.serviceOrderForm.supplierPaid),
        receivedAccount: (this.serviceOrderForm.receivedAccount || '').trim(),
        supplierPaidAccount: (this.serviceOrderForm.supplierPaidAccount || '').trim(),
        syncCustomerAccount: Boolean((this.serviceOrderForm.receivedAccount || '').trim()),
        syncSupplierAccount: Boolean((this.serviceOrderForm.supplierPaidAccount || '').trim()),
        date: this.serviceOrderForm.date || new Date().toISOString().slice(0, 10),
        note: (this.serviceOrderForm.note || '').trim()
      };

      try {
        const url = this.serviceOrderForm._id 
          ? `/api/service-orders/${this.serviceOrderForm._id}`
          : '/api/service-orders';
        const method = this.serviceOrderForm._id ? 'PUT' : 'POST';

        const res = await this.authFetch(url, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (data.success) {
          const isArchivedNow = Boolean(payload.customerPaid) && (Boolean(payload.supplierPaid) || (Number(payload.costPrice) || 0) <= 0);
          const archiveSuffix = isArchivedNow ? ' (đã xong 2 chiều → tự động vào 📦 Kho lưu trữ)' : '';
          this.notify(
            this.serviceOrderForm._id
              ? `✓ Đã cập nhật đơn hàng${archiveSuffix}!`
              : (isNewCustomer
                ? `✓ Đã lưu khách hàng mới "${payload.customerName}" & ghi nhận đơn hàng${archiveSuffix}!`
                : `✓ Đã ghi nhận đơn hàng cho "${payload.customerName}"${archiveSuffix}!`)
          );
          this.modals.service = false;
          await this.fetchDashboard();
          await this.fetchProjectionHealth();
        } else {
          alert('Lỗi: ' + (data.message || data.error));
        }
      } catch (err) {
        alert('Lỗi: ' + err.message);
      }
    },

    defaultBankAccountName() {
      const list = this.dashboard?.accounts?.list || [];
      const vcb = list.find(a => /vietcombank/i.test(a.name || ''));
      if (vcb) return vcb.name;
      return (list[0] && list[0].name) || 'Vietcombank';
    },

    // Multi-select helpers cho Sổ Đơn Hàng
    isOrderSelected(id) {
      return this.selectedOrderIds.includes(String(id));
    },

    toggleSelectOrder(id) {
      const strId = String(id);
      const idx = this.selectedOrderIds.indexOf(strId);
      if (idx === -1) {
        this.selectedOrderIds.push(strId);
      } else {
        this.selectedOrderIds.splice(idx, 1);
      }
    },

    areAllFilteredOrdersSelected() {
      const list = this.filteredServiceOrders || [];
      if (list.length === 0) return false;
      return list.every(o => this.selectedOrderIds.includes(String(o._id)));
    },

    toggleSelectAllOrders() {
      const list = this.filteredServiceOrders || [];
      if (this.areAllFilteredOrdersSelected()) {
        const filteredSet = new Set(list.map(o => String(o._id)));
        this.selectedOrderIds = this.selectedOrderIds.filter(id => !filteredSet.has(id));
      } else {
        const nextSet = new Set([...this.selectedOrderIds, ...list.map(o => String(o._id))]);
        this.selectedOrderIds = Array.from(nextSet);
      }
    },

    get selectedOrdersSummary() {
      const all = this.dashboard?.allOrders || [];
      const selectedSet = new Set(this.selectedOrderIds.map(String));
      const selected = all.filter(o => selectedSet.has(String(o._id)));

      const unpaidCust = selected.filter(o => !o.customerPaid);
      const paidCust = selected.filter(o => o.customerPaid);
      const unpaidSup = selected.filter(o => !o.supplierPaid && (Number(o.costPrice) || 0) > 0);
      const paidSup = selected.filter(o => o.supplierPaid && (Number(o.costPrice) || 0) > 0);

      const unpaidCustomerTotal = unpaidCust.reduce((s, o) => s + (Number(o.salePrice) || 0), 0);
      const unpaidSupplierTotal = unpaidSup.reduce((s, o) => s + (Number(o.costPrice) || 0), 0);

      return {
        count: selected.length,
        unpaidCustomerCount: unpaidCust.length,
        unpaidCustomerTotal,
        unpaidCustomerAmount: unpaidCustomerTotal,
        paidCustomerCount: paidCust.length,
        paidCustomerTotal: paidCust.reduce((s, o) => s + (Number(o.salePrice) || 0), 0),
        unpaidSupplierCount: unpaidSup.length,
        unpaidSupplierTotal,
        unpaidSupplierAmount: unpaidSupplierTotal,
        paidSupplierCount: paidSup.length,
        paidSupplierTotal: paidSup.reduce((s, o) => s + (Number(o.costPrice) || 0), 0)
      };
    },

    openOrderSettlementModal(orderIds, action = 'customer_paid', preferredAccount = '') {
      const ids = (Array.isArray(orderIds) ? orderIds : [orderIds]).map(String).filter(Boolean);
      if (ids.length === 0) {
        alert('Vui lòng chọn ít nhất 1 đơn hàng!');
        return;
      }

      const all = this.dashboard?.allOrders || [];
      const idSet = new Set(ids);
      const targetOrders = all.filter(o => idSet.has(String(o._id)));
      const defaultAcc = preferredAccount || this.defaultBankAccountName();

      let custCount = 0;
      let custAmt = 0;
      let supCount = 0;
      let supAmt = 0;

      targetOrders.forEach(o => {
        if (action === 'customer_paid' || action === 'both_paid') {
          if (!o.customerPaid) {
            custCount++;
            custAmt += (Number(o.salePrice) || 0);
          }
        } else if (action === 'customer_unpaid') {
          if (o.customerPaid) {
            custCount++;
            custAmt += (Number(o.salePrice) || 0);
          }
        }

        if (action === 'supplier_paid' || action === 'both_paid') {
          if (!o.supplierPaid && (Number(o.costPrice) || 0) > 0) {
            supCount++;
            supAmt += (Number(o.costPrice) || 0);
          }
        } else if (action === 'supplier_unpaid') {
          if (o.supplierPaid) {
            supCount++;
            supAmt += (Number(o.costPrice) || 0);
          }
        }
      });

      const namesPreview = targetOrders.slice(0, 3).map(o => o.customerName).join(', ') +
        (targetOrders.length > 3 ? ` và ${targetOrders.length - 3} đơn khác` : '');

      const titleMap = {
        customer_paid: 'Thu tiền khách hàng (+ Cộng Ngân hàng)',
        supplier_paid: 'Trả vốn Nhà cung cấp (- Trừ Ngân hàng)',
        both_paid: 'Tất toán cả Thu khách & Trả vốn NCC',
        customer_unpaid: 'Hoàn tác: Chuyển về Chưa thu tiền khách',
        supplier_unpaid: 'Hoàn tác: Chuyển về Chưa trả vốn NCC'
      };

      this.orderSettlementForm = {
        orderIds: ids,
        action,
        mode: action,
        accountName: defaultAcc,
        supplierAccountName: defaultAcc,
        receivedAccount: defaultAcc,
        supplierPaidAccount: defaultAcc,
        syncToAccount: true,
        date: new Date().toISOString().slice(0, 10),
        loading: false,
        title: titleMap[action] || 'Cập nhật trạng thái đơn hàng',
        summaryTitle: namesPreview,
        totalCustomerAmount: custAmt,
        totalSupplierAmount: supAmt,
        customerCount: custCount,
        supplierCount: supCount
      };

      this.modals.orderSettlement = true;
    },

    async submitOrderSettlement() {
      if (this.orderSettlementForm.loading) return;
      this.orderSettlementForm.loading = true;
      try {
        const act = this.orderSettlementForm.action || this.orderSettlementForm.mode;
        const chosenCustAcc = act === 'both_paid'
          ? this.orderSettlementForm.receivedAccount
          : this.orderSettlementForm.accountName;
        const chosenSupAcc = act === 'both_paid'
          ? this.orderSettlementForm.supplierPaidAccount
          : (this.orderSettlementForm.accountName || this.orderSettlementForm.supplierAccountName);
        const shouldSync = act === 'both_paid'
          ? Boolean(chosenCustAcc || chosenSupAcc)
          : (act.includes('unpaid') ? true : Boolean(this.orderSettlementForm.accountName));

        const res = await this.authFetch('/api/service-orders/batch-settle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            orderIds: this.orderSettlementForm.orderIds,
            action: act,
            accountName: chosenCustAcc || '',
            supplierAccountName: chosenSupAcc || '',
            syncToAccount: shouldSync,
            date: this.orderSettlementForm.date
          })
        });
        const data = await res.json();
        if (data.success) {
          // Cập nhật tức thì (Optimistic UI) để tránh nhảy trạng thái
          const idSet = new Set(this.orderSettlementForm.orderIds.map(String));
          let newlyArchivedCount = 0;
          (this.dashboard?.allOrders || []).forEach(o => {
            if (idSet.has(String(o._id))) {
              const wasArchived = this.isOrderArchived(o);
              if (act === 'customer_paid' || act === 'both_paid') {
                o.customerPaid = true;
                o.receivedAccount = chosenCustAcc || o.receivedAccount;
              } else if (act === 'customer_unpaid') {
                o.customerPaid = false;
              }
              if (act === 'supplier_paid' || act === 'both_paid') {
                if ((Number(o.costPrice) || 0) > 0) {
                  o.supplierPaid = true;
                  o.supplierPaidAccount = chosenSupAcc || o.supplierPaidAccount;
                }
              } else if (act === 'supplier_unpaid') {
                o.supplierPaid = false;
              }
              if (!wasArchived && this.isOrderArchived(o)) {
                newlyArchivedCount++;
              }
            }
          });

          const baseMsg = data.message || '✓ Đã cập nhật trạng thái đơn hàng & đồng bộ sổ!';
          this.notify(
            newlyArchivedCount > 0
              ? `${baseMsg} • 📦 Đã chuyển ${newlyArchivedCount} đơn xong 2 chiều vào Kho lưu trữ!`
              : baseMsg
          );
          this.modals.orderSettlement = false;
          this.selectedOrderIds = [];
          this.customerDebtModal.selectedOrderIds = [];
          await this.fetchDashboard();
          await this.fetchProjectionHealth();
        } else {
          alert('Lỗi: ' + (data.message || data.error));
        }
      } catch (err) {
        alert('Lỗi: ' + err.message);
      } finally {
        this.orderSettlementForm.loading = false;
      }
    },

    toggleCustomerPaid(order) {
      if (!order || !order._id) return;
      const nextAction = order.customerPaid ? 'customer_unpaid' : 'customer_paid';
      this.openOrderSettlementModal([order._id], nextAction, order.receivedAccount);
    },

    toggleSupplierPaid(order) {
      if (!order || !order._id) return;
      const nextAction = order.supplierPaid ? 'supplier_unpaid' : 'supplier_paid';
      this.openOrderSettlementModal([order._id], nextAction, order.supplierPaidAccount || order.receivedAccount);
    },

    async deleteServiceOrder(order) {
      if (!confirm(`Xác nhận xóa đơn hàng của khách "${order.customerName}" (${this.formatVND(order.salePrice)})?\n(Nếu đơn đã cộng/trừ tiền ngân hàng, hệ thống sẽ tự động hoàn tác số dư tương ứng)`)) return;
      try {
        const res = await this.authFetch(`/api/service-orders/${order._id}`, {
          method: 'DELETE'
        });
        const data = await res.json();
        if (data.success) {
          this.notify('🗑️ Đã xóa đơn hàng!');
          this.selectedOrderIds = this.selectedOrderIds.filter(id => id !== String(order._id));
          await this.fetchDashboard();
          await this.fetchProjectionHealth();
        } else {
          alert('Lỗi: ' + (data.message || data.error));
        }
      } catch (err) {
        alert('Lỗi: ' + err.message);
      }
    },

    // ==================== 4. LỊCH NHẮC DÒNG TIỀN (TIMELINE CRUD) ====================
    openReminderModal(rem = null) {
      if (rem) {
        this.editingReminderId = rem._id;
        this.reminderForm = {
          date: rem.date,
          title: rem.title,
          amount: rem.amount,
          type: rem.type || 'expense',
          hubRole: rem.hubRole || 'hub1_income',
          notes: rem.notes || ''
        };
      } else {
        this.editingReminderId = null;
        this.reminderForm = {
          date: new Date().toISOString().slice(0, 10),
          title: '',
          amount: '',
          type: 'expense',
          hubRole: 'hub1_income',
          notes: ''
        };
      }
      this.modals.reminder = true;
    },

    copyReminder(rem) {
      this.editingReminderId = null;
      this.reminderForm = {
        date: rem.date,
        title: rem.title + ' (Bản sao)',
        amount: rem.amount,
        type: rem.type || 'expense',
        hubRole: rem.hubRole || 'hub1_income',
        notes: rem.notes || ''
      };
      this.modals.reminder = true;
      this.notify('📋 Đã sao chép dòng nhắc!');
    },

    async submitReminder() {
      try {
        const url = this.editingReminderId ? `/api/reminders/${this.editingReminderId}` : '/api/reminders';
        const method = this.editingReminderId ? 'PUT' : 'POST';

        const res = await this.authFetch(url, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(this.reminderForm)
        });
        const data = await res.json();
        if (data.success) {
          this.notify(this.editingReminderId ? '✓ Đã cập nhật dòng nhắc!' : '✓ Đã thêm lịch nhắc mới!');
          this.modals.reminder = false;
          this.fetchDashboard();
        } else {
          alert('Lỗi: ' + (data.message || data.error));
        }
      } catch (err) {
        alert('Lỗi: ' + err.message);
      }
    },

    async toggleReminderStatus(id) {
      try {
        const res = await this.authFetch(`/api/reminders/${id}/toggle-status`, { method: 'PATCH' });
        const data = await res.json();
        if (data.success) {
          this.notify('✓ Đã cập nhật trạng thái nhắc nhở!');
          this.fetchDashboard();
        }
      } catch (err) {
        alert('Lỗi: ' + err.message);
      }
    },

    async deleteReminder(id, title) {
      if (!confirm(`Xóa dòng nhắc "${title}"?`)) return;
      try {
        const res = await this.authFetch(`/api/reminders/${id}`, { method: 'DELETE' });
        const data = await res.json();
        if (data.success) {
          this.notify('🗑️ Đã xóa dòng nhắc!');
          this.fetchDashboard();
        }
      } catch (err) {
        alert('Lỗi: ' + err.message);
      }
    },

    // ==================== 5. SỔ NỢ 2 CHIỀU (CÓ HẠN / KHÔNG HẠN, TRẢ TỪNG PHẦN & ĐỒNG BỘ NGÂN HÀNG) ====================
    getDebtRemaining(d) {
      if (!d || d.status === 'paid') return 0;
      return Math.max(0, (Number(d.amount) || 0) - (Number(d.paidAmount) || 0));
    },

    isDebtTimedClient(d) {
      if (!d) return false;
      if (d.termType === 'open_ended') return false;
      return Boolean(d.dueDate && String(d.dueDate).trim());
    },

    get filteredDebts() {
      let list = [...(this.dashboard?.allDebts || [])];
      if (this.debtFilter === 'timed') list = list.filter(d => this.isDebtTimedClient(d));
      else if (this.debtFilter === 'open_ended') list = list.filter(d => !this.isDebtTimedClient(d));
      else if (this.debtFilter === 'receivable') list = list.filter(d => d.type === 'receivable');
      else if (this.debtFilter === 'payable') list = list.filter(d => d.type === 'payable');
      else if (this.debtFilter === 'pending') list = list.filter(d => d.status !== 'paid');
      else if (this.debtFilter === 'paid') list = list.filter(d => d.status === 'paid');

      return list.sort((a, b) => {
        const statusRankA = a.status === 'paid' ? 2 : (this.isDebtTimedClient(a) ? 0 : 1);
        const statusRankB = b.status === 'paid' ? 2 : (this.isDebtTimedClient(b) ? 0 : 1);
        if (statusRankA !== statusRankB) return statusRankA - statusRankB;
        if (statusRankA === 0) return String(a.dueDate || '').localeCompare(String(b.dueDate || ''));
        return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
      });
    },

    openDebtModal(debt = null) {
      const todayStr = new Date().toISOString().slice(0, 10);
      if (debt) {
        this.editingDebtId = debt._id;
        const resolvedTerm = this.isDebtTimedClient(debt) ? 'timed' : 'open_ended';
        this.debtForm = {
          type: debt.type,
          termType: resolvedTerm,
          personName: debt.personName,
          amount: debt.amount,
          dueDate: debt.dueDate || todayStr,
          hubRole: debt.hubRole || 'hub4_personal',
          originAccount: debt.originAccount || '',
          originDate: debt.originDate || todayStr,
          status: debt.status || 'pending',
          settledAccount: debt.settledAccount || '',
          syncToAccount: debt.status === 'paid' ? Boolean(debt.accountSynced) : Boolean(debt.settledAccount),
          note: debt.note || ''
        };
      } else {
        this.editingDebtId = null;
        this.debtForm = {
          type: 'receivable',
          termType: 'timed',
          personName: '',
          amount: '',
          dueDate: todayStr,
          hubRole: 'hub4_personal',
          originAccount: '', // Mặc định bỏ trống; chọn ngân hàng nếu là khoản vay/cho mượn MỚI phát sinh hôm nay
          originDate: todayStr,
          status: 'pending',
          settledAccount: '',
          syncToAccount: false,
          note: ''
        };
      }
      this.modals.debt = true;
    },

    copyDebt(debt) {
      const todayStr = new Date().toISOString().slice(0, 10);
      this.editingDebtId = null;
      this.debtForm = {
        type: debt.type,
        termType: this.isDebtTimedClient(debt) ? 'timed' : 'open_ended',
        personName: debt.personName + ' (Bản sao)',
        amount: debt.amount,
        dueDate: debt.dueDate || todayStr,
        hubRole: debt.hubRole || 'hub4_personal',
        originAccount: '', // Bản sao mặc định bỏ trống ngân hàng phát sinh để tránh trừ/cộng nhầm
        originDate: todayStr,
        status: 'pending',
        settledAccount: '',
        syncToAccount: false,
        note: debt.note || ''
      };
      this.modals.debt = true;
      this.notify('📋 Đã sao chép khoản nợ!');
    },

    async submitDebt() {
      try {
        if (!this.debtForm.personName || !this.debtForm.personName.trim()) {
          alert('Vui lòng nhập tên đối tượng nợ!');
          return;
        }
        if ((Number(this.debtForm.amount) || 0) <= 0) {
          alert('Số tiền nợ phải lớn hơn 0đ!');
          return;
        }
        if (this.debtForm.termType === 'timed' && !this.debtForm.dueDate) {
          alert('Vui lòng chọn ngày đáo hạn cho khoản Nợ Có Thời Hạn!');
          return;
        }

        // Phanh an toàn Két Đóng Băng nếu rút tiền ra (cho mượn từ Két Khóa, hoặc tất toán nợ phải trả từ Két Khóa)
        if (this.debtForm.originAccount && this.debtForm.type === 'receivable') {
          const originAccObj = this.getAccountByName(this.debtForm.originAccount);
          if (originAccObj && originAccObj.isLockedVault) {
            const ok = confirm(`🔒 CẢNH BÁO KÉT ĐÓNG BĂNG!\n\nBạn đang trích ${this.formatVND(this.debtForm.amount)} cho "${this.debtForm.personName}" mượn TỪ tài khoản Két Đóng Băng "${this.debtForm.originAccount}".\n\nBạn có chắc chắn muốn tiếp tục không?`);
            if (!ok) return;
          }
        }
        if (this.debtForm.status === 'paid' && this.debtForm.settledAccount && this.debtForm.type === 'payable') {
          const settleAccObj = this.getAccountByName(this.debtForm.settledAccount);
          if (settleAccObj && settleAccObj.isLockedVault) {
            const ok = confirm(`🔒 CẢNH BÁO KÉT ĐÓNG BĂNG!\n\nBạn đang trích tiền trả nợ "${this.debtForm.personName}" TỪ tài khoản Két Đóng Băng "${this.debtForm.settledAccount}".\n\nBạn có chắc chắn muốn tiếp tục không?`);
            if (!ok) return;
          }
        }

        const url = this.editingDebtId ? `/api/debts/${this.editingDebtId}` : '/api/debts';
        const method = this.editingDebtId ? 'PUT' : 'POST';

        const payload = {
          ...this.debtForm,
          dueDate: this.debtForm.termType === 'timed' ? this.debtForm.dueDate : '',
          originAccount: this.debtForm.originAccount || '',
          originDate: this.debtForm.originAccount ? (this.debtForm.originDate || new Date().toISOString().slice(0, 10)) : '',
          settledAccount: this.debtForm.settledAccount || '',
          syncToAccount: this.debtForm.status === 'paid' ? Boolean((this.debtForm.settledAccount || '').trim()) : true
        };

        const res = await this.authFetch(url, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (data.success) {
          this.notify(this.editingDebtId ? '✓ Đã cập nhật khoản nợ!' : '✓ Đã thêm khoản nợ mới!');
          this.modals.debt = false;
          await this.fetchDashboard();
          await this.fetchUpcomingTransactions();
          await this.fetchProjectionHealth();
        } else {
          alert('Lỗi: ' + (data.message || data.error));
        }
      } catch (err) {
        alert('Lỗi: ' + err.message);
      }
    },

    openDebtPartialModal(debt) {
      if (!debt || debt.status === 'paid') return;
      const defaultAcc = debt.settledAccount || (this.dashboard?.accounts?.list && this.dashboard.accounts.list.find(a => !a.isLockedVault)?.name) || '';
      const rem = this.getDebtRemaining(debt);
      this.debtPartialForm = {
        debtId: debt._id,
        personName: debt.personName,
        type: debt.type,
        totalAmount: Number(debt.amount) || 0,
        paidAmount: Number(debt.paidAmount) || 0,
        remainingAmount: rem,
        payAmount: '',
        accountName: defaultAcc,
        syncToAccount: true,
        date: new Date().toISOString().slice(0, 10),
        note: '',
        loading: false
      };
      this.modals.debtPartial = true;
    },

    async submitDebtPartialPayment() {
      if (this.debtPartialForm.loading) return;
      const amt = Number(this.debtPartialForm.payAmount) || 0;
      if (amt <= 0) {
        alert('Vui lòng nhập số tiền thanh toán lớn hơn 0đ!');
        return;
      }
      if (amt > this.debtPartialForm.remainingAmount + 1) {
        alert(`Số tiền thanh toán vượt quá số nợ còn lại (${this.formatVND(this.debtPartialForm.remainingAmount)})!`);
        return;
      }

      if (this.debtPartialForm.type === 'payable' && this.debtPartialForm.accountName) {
        const accObj = this.getAccountByName(this.debtPartialForm.accountName);
        if (accObj && accObj.isLockedVault) {
          const ok = confirm(`🔒 CẢNH BÁO KÉT ĐÓNG BĂNG!\n\nBạn đang trích ${this.formatVND(amt)} trả nợ "${this.debtPartialForm.personName}" TỪ tài khoản Két Đóng Băng "${this.debtPartialForm.accountName}".\n\nBạn có chắc chắn muốn tiếp tục không?`);
          if (!ok) return;
        }
      }

      this.debtPartialForm.loading = true;
      try {
        const cleanAcc = (this.debtPartialForm.accountName || '').trim();
        const res = await this.authFetch(`/api/debts/${this.debtPartialForm.debtId}/partial-pay`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            amount: amt,
            accountName: cleanAcc,
            syncToAccount: Boolean(cleanAcc),
            date: this.debtPartialForm.date,
            note: this.debtPartialForm.note
          })
        });
        const data = await res.json();
        if (data.success) {
          this.notify(data.message || '✓ Đã ghi nhận thanh toán 1 phần!');
          this.modals.debtPartial = false;
          await this.fetchDashboard();
          await this.fetchUpcomingTransactions();
          await this.fetchProjectionHealth();
        } else {
          alert('Lỗi: ' + (data.message || data.error));
        }
      } catch (err) {
        alert('Lỗi: ' + err.message);
      } finally {
        this.debtPartialForm.loading = false;
      }
    },

    // Multi-select helpers cho Sổ Nợ 2 Chiều
    isDebtSelected(id) {
      return this.selectedDebtIds.includes(String(id));
    },

    toggleSelectDebt(id) {
      const strId = String(id);
      const idx = this.selectedDebtIds.indexOf(strId);
      if (idx === -1) {
        this.selectedDebtIds.push(strId);
      } else {
        this.selectedDebtIds.splice(idx, 1);
      }
    },

    areAllDebtsSelected() {
      const list = this.dashboard?.allDebts || [];
      if (list.length === 0) return false;
      return list.every(d => this.selectedDebtIds.includes(String(d._id)));
    },

    toggleSelectAllDebts() {
      const list = this.dashboard?.allDebts || [];
      if (this.areAllDebtsSelected()) {
        this.selectedDebtIds = [];
      } else {
        this.selectedDebtIds = list.map(d => String(d._id));
      }
    },

    get selectedDebtsSummary() {
      const all = this.dashboard?.allDebts || [];
      const selectedSet = new Set(this.selectedDebtIds.map(String));
      const selected = all.filter(d => selectedSet.has(String(d._id)));

      const pending = selected.filter(d => d.status !== 'paid');
      const paid = selected.filter(d => d.status === 'paid');
      const pendingRec = pending.filter(d => d.type === 'receivable');
      const pendingPay = pending.filter(d => d.type === 'payable');

      return {
        count: selected.length,
        pendingCount: pending.length,
        paidCount: paid.length,
        pendingReceivableCount: pendingRec.length,
        pendingReceivableTotal: pendingRec.reduce((s, d) => s + (Number(d.amount) || 0), 0),
        pendingPayableCount: pendingPay.length,
        pendingPayableTotal: pendingPay.reduce((s, d) => s + (Number(d.amount) || 0), 0)
      };
    },

    openDebtSettlementModal(debtIds, action = 'paid', preferredAccount = '') {
      const ids = (Array.isArray(debtIds) ? debtIds : [debtIds]).map(String).filter(Boolean);
      if (ids.length === 0) {
        alert('Vui lòng chọn ít nhất 1 khoản nợ!');
        return;
      }

      const all = this.dashboard?.allDebts || [];
      const idSet = new Set(ids);
      const targetDebts = all.filter(d => idSet.has(String(d._id)));
      const defaultAcc = preferredAccount || (this.dashboard?.accounts?.list && this.dashboard.accounts.list.find(a => !a.isLockedVault)?.name) || '';

      let recCount = 0;
      let recAmt = 0;
      let payCount = 0;
      let payAmt = 0;

      targetDebts.forEach(d => {
        if (action === 'paid' && d.status !== 'paid') {
          const rem = this.getDebtRemaining(d);
          if (d.type === 'receivable') {
            recCount++;
            recAmt += rem;
          } else {
            payCount++;
            payAmt += rem;
          }
        } else if (action === 'pending' && d.status === 'paid') {
          if (d.type === 'receivable') {
            recCount++;
            recAmt += (Number(d.amount) || 0);
          } else {
            payCount++;
            payAmt += (Number(d.amount) || 0);
          }
        }
      });

      const namesPreview = targetDebts.slice(0, 3).map(d => d.personName).join(', ') +
        (targetDebts.length > 3 ? ` và ${targetDebts.length - 3} khoản khác` : '');

      this.debtSettlementForm = {
        debtIds: ids,
        action,
        targetStatus: action,
        accountName: defaultAcc,
        syncToAccount: true,
        date: new Date().toISOString().slice(0, 10),
        loading: false,
        title: action === 'paid'
          ? 'Tất toán khoản nợ & Chọn Ngân hàng'
          : 'Hoàn tác khoản nợ về Chờ Trả',
        summaryTitle: namesPreview,
        receivableAmount: recAmt,
        payableAmount: payAmt,
        receivableCount: recCount,
        payableCount: payCount
      };

      this.modals.debtSettlement = true;
    },

    async submitDebtSettlement() {
      if (this.debtSettlementForm.loading) return;
      const act = this.debtSettlementForm.action || this.debtSettlementForm.targetStatus || 'paid';
      const cleanAcc = (this.debtSettlementForm.accountName || '').trim();
      if (act === 'paid' && cleanAcc && this.debtSettlementForm.payableAmount > 0) {
        const accObj = this.getAccountByName(cleanAcc);
        if (accObj && accObj.isLockedVault) {
          const ok = confirm(`🔒 CẢNH BÁO KÉT ĐÓNG BĂNG!\n\nBạn đang trích tiền trả nợ (${this.formatVND(this.debtSettlementForm.payableAmount)}) TỪ tài khoản Két Đóng Băng "${cleanAcc}".\n\nBạn có chắc chắn muốn tiếp tục không?`);
          if (!ok) return;
        }
      }
      this.debtSettlementForm.loading = true;
      try {
        const shouldSync = act === 'pending' ? true : Boolean(cleanAcc);
        const res = await this.authFetch('/api/debts/batch-settle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            debtIds: this.debtSettlementForm.debtIds,
            action: act,
            accountName: cleanAcc,
            syncToAccount: shouldSync,
            date: this.debtSettlementForm.date
          })
        });
        const data = await res.json();
        if (data.success) {
          const idSet = new Set(this.debtSettlementForm.debtIds.map(String));
          const targetStatus = this.debtSettlementForm.action === 'pending' ? 'pending' : 'paid';
          (this.dashboard?.allDebts || []).forEach(d => {
            if (idSet.has(String(d._id))) {
              d.status = targetStatus;
              if (targetStatus === 'paid') {
                d.settledAccount = this.debtSettlementForm.accountName;
              }
            }
          });

          this.notify(data.message || '✓ Đã cập nhật trạng thái khoản nợ & đồng bộ sổ!');
          this.modals.debtSettlement = false;
          this.selectedDebtIds = [];
          await this.fetchDashboard();
          await this.fetchUpcomingTransactions();
          await this.fetchProjectionHealth();
        } else {
          alert('Lỗi: ' + (data.message || data.error));
        }
      } catch (err) {
        alert('Lỗi: ' + err.message);
      } finally {
        this.debtSettlementForm.loading = false;
      }
    },

    toggleDebtStatus(debtOrId) {
      const id = typeof debtOrId === 'object' ? debtOrId?._id : debtOrId;
      const debt = typeof debtOrId === 'object'
        ? debtOrId
        : (this.dashboard?.allDebts || []).find(d => String(d._id) === String(id));
      if (!debt) return;
      const nextAction = debt.status === 'paid' ? 'pending' : 'paid';
      this.openDebtSettlementModal([debt._id], nextAction, debt.settledAccount);
    },

    async deleteDebt(id, name) {
      if (!confirm(`Xóa khoản nợ của "${name}"?\n(Nếu khoản nợ đã cộng/trừ vào tài khoản ngân hàng, hệ thống sẽ tự động hoàn tác số dư tương ứng)`)) return;
      try {
        const res = await this.authFetch(`/api/debts/${id}`, { method: 'DELETE' });
        const data = await res.json();
        if (data.success) {
          this.notify('🗑️ Đã xóa khoản nợ!');
          this.selectedDebtIds = this.selectedDebtIds.filter(dId => dId !== String(id));
          await this.fetchDashboard();
          await this.fetchUpcomingTransactions();
          await this.fetchProjectionHealth();
        }
      } catch (err) {
        alert('Lỗi: ' + err.message);
      }
    },

    // ==================== 6. BỮA ĂN NHÓM & QUỸ GIA ĐÌNH (REQUEST 2 ENGINE) ====================
    openNewDiningBillModal() {
      this.editingDiningId = null;
      const cat = this.diningCategory === 'family' ? 'family' : 'work';
      const defaultAcc = (this.dashboard.accounts.list && this.dashboard.accounts.list[0]?.name) || 'Vietcombank';

      this.diningBillForm = {
        category: cat,
        mealTitle: cat === 'family' ? 'Chi tiêu / Ăn uống gia đình' : 'Cơm trưa văn phòng',
        date: new Date().toISOString().slice(0, 10),
        totalBill: 150000,
        paidAccount: defaultAcc,
        deductFromAccount: true,
        deductWeeklyLimit: cat === 'work',
        splitMode: 'equal',
        includeMe: true,
        myShare: 0,
        participants: [],
        notes: ''
      };

      this.populateBillParticipants();
      this.recalculateBillSplits();
      this.modals.diningBill = true;
    },

    get currentBillOwnerLabel() {
      const cat = this.diningBillForm.category;
      const allMembers = this.dashboard.card4_dining?.allMembers || [];
      const ownerMember = allMembers.find(m =>
        (cat === 'family' ? m.group === 'family' : m.group !== 'family') &&
        (m.isOwner || isOwnerMemberClient(m))
      );
      if (ownerMember) return `👑 ${ownerMember.name} — Chủ sổ`;
      return '👤 Tôi (Chủ sổ)';
    },

    get billSplitSummary() {
      const total = Number(this.diningBillForm.totalBill) || 0;
      const selected = (this.diningBillForm.participants || []).filter(p => p.selected);
      const othersSum = selected.reduce((sum, p) => sum + (Number(p.customAmount) || 0), 0);
      const myShare = this.diningBillForm.includeMe ? (Number(this.diningBillForm.myShare) || 0) : 0;
      const allocated = othersSum + myShare;
      const diff = total - allocated;
      const participantCount = selected.length + (this.diningBillForm.includeMe ? 1 : 0);
      return {
        total,
        othersSum,
        myShare,
        allocated,
        diff,
        participantCount,
        isOver: othersSum > total + 0.5 || allocated > total + 0.5,
        isExact: total > 0 && participantCount > 0 && Math.abs(diff) <= 1
      };
    },

    populateBillParticipants(existingSplits = null) {
      const cat = this.diningBillForm.category;
      const allMembers = [...(this.dashboard.card4_dining.allMembers || [])];
      allMembers.sort((a, b) => {
        const oA = getMemberSortIndex(a.name, a.group);
        const oB = getMemberSortIndex(b.name, b.group);
        if (oA !== oB) return oA - oB;
        return (a.name || '').localeCompare(b.name || '', 'vi');
      });
      // QUAN TRỌNG: Loại bỏ bản ghi Chủ sổ (như "Thuý (tôi)") khỏi danh sách thành viên khác
      // để tránh lỗi trùng 2 bản thể ("Tôi" + "Thuý (tôi)") làm chia nhầm thành 7 suất thay vì 6 suất!
      const relevantMembers = allMembers.filter(m =>
        (cat === 'family' ? m.group === 'family' : m.group !== 'family') &&
        !m.isOwner && !isOwnerMemberClient(m)
      );

      this.diningBillForm.participants = relevantMembers.map(m => {
        let selected = true;
        let customAmount = 0;

        if (existingSplits && existingSplits.length > 0) {
          const match = existingSplits.find(sp =>
            !sp.isMe && !isOwnerMemberClient(sp.personName, sp.personKey) && (
              (m._id && sp.memberId && String(sp.memberId) === String(m._id)) ||
              (m.id && sp.memberId && String(sp.memberId) === String(m.id)) ||
              normalizeMemberName(sp.personKey) === normalizeMemberName(m.personKey) ||
              normalizeMemberName(sp.personName) === normalizeMemberName(m.name)
            )
          );
          if (match) {
            selected = true;
            customAmount = Number(match.amount) || 0;
          } else {
            selected = false;
          }
        }

        return {
          memberId: m._id || m.id || null,
          personKey: m.personKey,
          name: m.name,
          selected,
          customAmount
        };
      });
    },

    onBillCategoryChange() {
      this.diningBillForm.deductWeeklyLimit = this.diningBillForm.category === 'work';
      this.populateBillParticipants();
      this.recalculateBillSplits();
    },

    selectAllParticipants(state) {
      this.diningBillForm.participants.forEach(p => p.selected = state);
      this.recalculateBillSplits();
    },

    recalculateBillSplits() {
      const total = Math.max(0, Number(this.diningBillForm.totalBill) || 0);
      const selected = this.diningBillForm.participants.filter(p => p.selected);
      const totalCount = selected.length + (this.diningBillForm.includeMe ? 1 : 0);

      if (this.diningBillForm.splitMode === 'equal') {
        if (totalCount > 0) {
          // Bảo toàn tổng tiền tuyệt đối (không mất / không dư dù 1đ)
          const baseShare = Math.floor(total / totalCount);
          const remainder = Math.round(total - baseShare * totalCount);
          if (this.diningBillForm.includeMe) {
            selected.forEach(p => p.customAmount = baseShare);
            this.diningBillForm.myShare = baseShare + remainder;
          } else {
            selected.forEach((p, idx) => {
              p.customAmount = baseShare + (idx < remainder ? 1 : 0);
            });
            this.diningBillForm.myShare = 0;
          }
        } else {
          this.diningBillForm.myShare = 0;
        }
      } else {
        // Custom split: Nếu có tham gia Chủ sổ, phần Chủ sổ là phần dư còn lại; nếu không tham gia, myShare = 0
        const othersSum = selected.reduce((sum, p) => sum + (Number(p.customAmount) || 0), 0);
        this.diningBillForm.myShare = this.diningBillForm.includeMe ? Math.max(0, total - othersSum) : 0;
      }
    },

    editDiningBill(bill) {
      this.editingDiningId = bill._id;
      const cat = bill.category || 'work';
      const effectiveOwnerShare = bill.effectiveMyShare !== undefined
        ? (Number(bill.effectiveMyShare) || 0)
        : (Number(bill.myShare) || 0);
      const hasOwnerParticipation = effectiveOwnerShare > 0 || (bill.splits || []).some(
        sp => (sp.isMe || isOwnerMemberClient(sp.personName, sp.personKey)) && (Number(sp.amount) || 0) > 0
      );

      this.diningBillForm = {
        category: cat,
        mealTitle: bill.mealTitle,
        date: bill.date,
        totalBill: bill.totalBill,
        paidAccount: bill.paidAccount || 'Vietcombank',
        deductFromAccount: bill.deductFromAccount !== false,
        deductWeeklyLimit: bill.deductWeeklyLimit !== false,
        splitMode: bill.splitMode || 'equal',
        includeMe: hasOwnerParticipation,
        myShare: effectiveOwnerShare,
        participants: [],
        notes: bill.notes || ''
      };

      this.populateBillParticipants(bill.splits);
      this.recalculateBillSplits();
      this.modals.diningBill = true;
    },

    copyDiningBill(bill) {
      this.editingDiningId = null;
      const cat = bill.category || 'work';
      const effectiveOwnerShare = bill.effectiveMyShare !== undefined
        ? (Number(bill.effectiveMyShare) || 0)
        : (Number(bill.myShare) || 0);
      const hasOwnerParticipation = effectiveOwnerShare > 0 || (bill.splits || []).some(
        sp => (sp.isMe || isOwnerMemberClient(sp.personName, sp.personKey)) && (Number(sp.amount) || 0) > 0
      );

      this.diningBillForm = {
        category: cat,
        mealTitle: bill.mealTitle + ' (Mới)',
        date: new Date().toISOString().slice(0, 10),
        totalBill: bill.totalBill,
        paidAccount: bill.paidAccount || 'Vietcombank',
        deductFromAccount: true,
        deductWeeklyLimit: bill.deductWeeklyLimit !== false,
        splitMode: bill.splitMode || 'equal',
        includeMe: hasOwnerParticipation,
        myShare: effectiveOwnerShare,
        participants: [],
        notes: bill.notes || ''
      };

      this.populateBillParticipants(bill.splits);
      this.recalculateBillSplits();
      this.modals.diningBill = true;
      this.notify('📋 Đã sao chép cấu hình chia tiền bữa ăn!');
    },

    async submitDiningBill() {
      try {
        this.recalculateBillSplits();
        const summary = this.billSplitSummary;
        if (summary.total <= 0) {
          this.notify('Tổng hóa đơn phải lớn hơn 0đ!', 'error');
          return;
        }
        if (summary.participantCount === 0) {
          this.notify('Vui lòng chọn ít nhất 1 người tham gia hóa đơn!', 'error');
          return;
        }
        if (summary.isOver) {
          this.notify(`Tổng tiền chia cho mọi người (${this.formatVND(summary.othersSum)}) đang vượt quá Tổng hóa đơn (${this.formatVND(summary.total)})!`, 'error');
          return;
        }
        if (!summary.isExact) {
          this.notify(`Tổng tiền chia (${this.formatVND(summary.allocated)}) chưa khớp Tổng hóa đơn (${this.formatVND(summary.total)}). Còn lệch ${this.formatVND(Math.abs(summary.diff))}!`, 'error');
          return;
        }

        const splits = [];
        const cat = this.diningBillForm.category;
        const finalMyShare = this.diningBillForm.includeMe ? (Number(this.diningBillForm.myShare) || 0) : 0;

        if (this.diningBillForm.includeMe && finalMyShare > 0) {
          splits.push({
            personKey: 'toi',
            personName: 'Tôi',
            amount: finalMyShare,
            paid: true,
            isMe: true,
            group: cat
          });
        }

        this.diningBillForm.participants
          .filter(p => p.selected)
          .forEach(p => {
            splits.push({
              memberId: p.memberId || undefined,
              personKey: p.personKey,
              personName: p.name,
              amount: Number(p.customAmount) || 0,
              paid: false,
              isMe: false,
              group: cat
            });
          });

        const payload = {
          date: this.diningBillForm.date,
          mealTitle: this.diningBillForm.mealTitle,
          category: cat,
          totalBill: Number(this.diningBillForm.totalBill) || 0,
          myShare: finalMyShare,
          splitMode: this.diningBillForm.splitMode,
          splits,
          paidAccount: this.diningBillForm.paidAccount,
          deductFromAccount: this.diningBillForm.deductFromAccount,
          deductWeeklyLimit: this.diningBillForm.deductWeeklyLimit,
          notes: this.diningBillForm.notes
        };

        const url = this.editingDiningId ? `/api/dining/bill/${this.editingDiningId}` : '/api/dining/bill';
        const method = this.editingDiningId ? 'PUT' : 'POST';

        const res = await this.authFetch(url, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (data.success) {
          this.notify(this.editingDiningId ? '✓ Đã cập nhật hóa đơn & tự động cân đối tài khoản!' : '✓ Đã ghi nhận bữa ăn & trừ số tiền ngân hàng thành công!');
          this.modals.diningBill = false;
          this.fetchDashboard();
        } else {
          alert('Lỗi: ' + (data.message || data.error));
        }
      } catch (err) {
        alert('Lỗi hệ thống: ' + err.message);
      }
    },

    async deleteDiningBill(id, title) {
      if (!confirm(`Xóa hóa đơn "${title}"?\nSố tiền đã trừ trong ngân hàng sẽ được tự động hoàn lại.`)) return;
      try {
        const res = await this.authFetch(`/api/dining/bill/${id}`, { method: 'DELETE' });
        const data = await res.json();
        if (data.success) {
          this.notify('🗑️ Đã xóa bữa ăn & hoàn trả số dư ngân hàng!');
          this.fetchDashboard();
        } else {
          alert('Lỗi: ' + (data.message || data.error));
        }
      } catch (err) {
        alert('Lỗi hệ thống: ' + err.message);
      }
    },

    // ==================== 7. NẠP / TRẢ TIỀN ĂN (SETTLEMENTS) ====================
    openSettlementModal(s = null) {
      const defaultAcc = (this.dashboard.accounts.list && this.dashboard.accounts.list[0]?.name) || 'Vietcombank';
      if (s) {
        this.editingSettlementId = s._id;
        this.settlementForm = {
          category: s.category || 'work',
          personName: s.personName,
          amount: s.amount,
          direction: s.direction || 'in',
          topupKind: s.topupKind || 'prepaid',
          accountName: s.accountName || defaultAcc,
          addToAccount: s.addToAccount !== false,
          note: s.note || '',
          date: s.date || new Date().toISOString().slice(0, 10)
        };
      } else {
        this.editingSettlementId = null;
        this.settlementForm = {
          category: this.diningCategory === 'family' ? 'family' : 'work',
          personName: '',
          amount: '',
          direction: 'in',
          topupKind: 'prepaid',
          accountName: defaultAcc,
          addToAccount: true,
          note: '',
          date: new Date().toISOString().slice(0, 10)
        };
      }
      this.modals.settlement = true;
    },

    copySettlement(s) {
      this.editingSettlementId = null;
      this.settlementForm = {
        category: s.category || 'work',
        personName: s.personName,
        amount: s.amount,
        direction: s.direction || 'in',
        topupKind: s.topupKind || 'prepaid',
        accountName: s.accountName || 'Vietcombank',
        addToAccount: true,
        note: s.note ? s.note + ' (Bản sao)' : '',
        date: new Date().toISOString().slice(0, 10)
      };
      this.modals.settlement = true;
      this.notify('📋 Đã sao chép giao dịch nạp / mượn!');
    },

    async submitSettlement() {
      try {
        const url = this.editingSettlementId ? `/api/dining/settlement/${this.editingSettlementId}` : '/api/dining/settlement';
        const method = this.editingSettlementId ? 'PUT' : 'POST';

        const res = await this.authFetch(url, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(this.settlementForm)
        });
        const data = await res.json();
        if (data.success) {
          this.notify(this.editingSettlementId ? '✓ Đã cập nhật giao dịch & số dư ngân hàng!' : '✓ Đã lưu thu/nạp tiền & cộng vào tài khoản ngân hàng!');
          this.modals.settlement = false;
          this.fetchDashboard();
        } else {
          alert('Lỗi: ' + (data.message || data.error));
        }
      } catch (err) {
        alert('Lỗi hệ thống: ' + err.message);
      }
    },

    async deleteSettlement(id, name) {
      if (!confirm(`Xóa giao dịch của "${name}"?\nNếu là giao dịch liên quan đến ngân hàng hoặc cấn trừ 2 sổ, hệ thống sẽ tự động hoàn tác số liệu.`)) return;
      try {
        const res = await this.authFetch(`/api/dining/settlement/${id}`, { method: 'DELETE' });
        const data = await res.json();
        if (data.success) {
          this.notify('🗑️ ' + (data.message || 'Đã xóa giao dịch nạp / mượn!'));
          this.fetchDashboard();
        } else {
          alert('Lỗi: ' + (data.message || data.error));
        }
      } catch (err) {
        alert('Lỗi hệ thống: ' + err.message);
      }
    },

    // ==================== CẤN TRỪ SỐ DƯ LIÊN QUỸ (KHÔNG CHUYỂN KHOẢN) ====================
    openTransferModal(memberName = null, currentGroup = null) {
      const duals = this.dualGroupMembers;
      if (!duals || duals.length === 0) {
        alert('Chưa có thành viên nào xuất hiện ở cả 2 sổ (Ăn nhóm & Gia đình).');
        return;
      }

      let selected = duals[0];
      if (memberName) {
        const norm = normalizeMemberName(memberName);
        const found = duals.find(d => normalizeMemberName(d.name) === norm);
        if (found) selected = found;
      }

      // Quyết định hướng chuyển: mặc định lấy bên đang có số dư dương làm nguồn
      let fromCat = currentGroup === 'family' ? 'family' : 'work';
      let toCat = fromCat === 'work' ? 'family' : 'work';

      if (fromCat === 'work' && selected.workBalance <= 0 && selected.familyBalance > 0) {
        fromCat = 'family';
        toCat = 'work';
      } else if (fromCat === 'family' && selected.familyBalance <= 0 && selected.workBalance > 0) {
        fromCat = 'work';
        toCat = 'family';
      }

      const sourceBal = fromCat === 'family' ? selected.familyBalance : selected.workBalance;
      const defaultAmount = sourceBal > 0 ? sourceBal : '';

      this.diningTransferForm = {
        memberName: selected.name,
        fromCategory: fromCat,
        toCategory: toCat,
        amount: defaultAmount,
        date: new Date().toISOString().slice(0, 10),
        note: ''
      };

      this.modals.transfer = true;
    },

    onTransferMemberChange() {
      const m = this.selectedTransferMember;
      if (!m) return;
      const sourceBal = this.diningTransferForm.fromCategory === 'family' ? m.familyBalance : m.workBalance;
      if (sourceBal > 0) {
        this.diningTransferForm.amount = sourceBal;
      }
    },

    swapTransferDirection() {
      const oldFrom = this.diningTransferForm.fromCategory;
      this.diningTransferForm.fromCategory = this.diningTransferForm.toCategory;
      this.diningTransferForm.toCategory = oldFrom;
      const m = this.selectedTransferMember;
      if (m) {
        const newSourceBal = this.diningTransferForm.fromCategory === 'family' ? m.familyBalance : m.workBalance;
        if (newSourceBal > 0) {
          this.diningTransferForm.amount = newSourceBal;
        }
      }
    },

    async submitDiningTransfer() {
      try {
        if (!this.diningTransferForm.memberName) {
          alert('Vui lòng chọn thành viên cần cấn trừ số dư.');
          return;
        }
        const amt = Number(this.diningTransferForm.amount);
        if (!amt || amt <= 0) {
          alert('Vui lòng nhập số tiền cấn trừ lớn hơn 0đ.');
          return;
        }

        const payload = {
          personName: this.diningTransferForm.memberName,
          fromCategory: this.diningTransferForm.fromCategory,
          toCategory: this.diningTransferForm.toCategory,
          amount: amt,
          date: this.diningTransferForm.date,
          note: this.diningTransferForm.note
        };

        const res = await this.authFetch('/api/dining/transfer-balance', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.message || data.error);

        this.notify('⚡ ' + (data.message || 'Cấn trừ số dư 2 sổ thành công!'));
        this.modals.transfer = false;
        await this.fetchDashboard();
      } catch (err) {
        console.error('Lỗi cấn trừ liên quỹ:', err);
        alert('Lỗi: ' + err.message);
      }
    },

    // ==================== 8. THÀNH VIÊN SỔ ĂN & GIA ĐÌNH ====================
    openMemberModal(m = null) {
      if (m) {
        this.editingMemberId = m._id || m.id;
        this.memberForm = {
          name: m.name,
          group: m.group || 'work',
          openingBalance: m.openingBalance || 0,
          isBadDebt: Boolean(m.isBadDebt),
          phone: m.phone || '',
          note: m.note || ''
        };
      } else {
        this.editingMemberId = null;
        this.memberForm = {
          name: '',
          group: this.diningCategory === 'family' ? 'family' : 'work',
          openingBalance: 0,
          isBadDebt: false,
          phone: '',
          note: ''
        };
      }
      this.modals.member = true;
    },

    async submitMember() {
      if (!this.memberForm.name || !this.memberForm.name.trim()) {
        alert('Vui lòng nhập tên thành viên!');
        return;
      }
      try {
        const url = this.editingMemberId ? `/api/dining/member/${this.editingMemberId}` : '/api/dining/member';
        const method = this.editingMemberId ? 'PUT' : 'POST';

        const res = await this.authFetch(url, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(this.memberForm)
        });
        const data = await res.json();
        if (data.success) {
          this.notify(this.editingMemberId ? '✓ Đã cập nhật thành viên!' : `✓ Đã thêm "${this.memberForm.name.trim()}" vào sổ ăn uống!`);
          this.modals.member = false;
          await this.fetchDashboard();
          await this.fetchProjectionHealth();
        } else {
          alert('Lỗi: ' + (data.message || data.error));
        }
      } catch (err) {
        alert('Lỗi: ' + err.message);
      }
    },

    async quickAddMemberInBill() {
      const name = (this.quickMemberName || '').trim();
      if (!name) {
        alert('Vui lòng nhập tên người muốn thêm vào sổ ăn uống!');
        return;
      }
      if (this.quickMemberLoading) return;
      this.quickMemberLoading = true;
      try {
        const targetGroup = this.diningBillForm.category === 'family' ? 'family' : 'work';
        const res = await this.authFetch('/api/dining/member', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name,
            group: targetGroup,
            openingBalance: 0
          })
        });
        const data = await res.json();
        if (data.success && data.member) {
          this.quickMemberName = '';
          this.notify(`✓ Đã thêm "${data.member.name}" vào sổ và chọn tham gia bữa ăn!`);
          // Thêm ngay vào danh sách người tham gia bữa ăn hiện tại
          this.diningBillForm.participants.push({
            personKey: data.member.personKey,
            name: data.member.name,
            selected: true,
            customAmount: 0
          });
          this.recalculateBillSplits();
          await this.fetchDashboard();
        } else {
          alert('Lỗi: ' + (data.message || data.error));
        }
      } catch (err) {
        alert('Lỗi: ' + err.message);
      } finally {
        this.quickMemberLoading = false;
      }
    },

    // Đánh dấu / Bỏ đánh dấu nợ dài hạn, khó đòi cho thành viên
    async toggleBadDebt(member) {
      const memberId = member.id || member._id;
      if (!memberId) return;

      const willBeBadDebt = !member.isBadDebt;
      const confirmMsg = willBeBadDebt
        ? `Đánh dấu khoản nợ của "${member.name}" là nợ dài hạn / khó đòi?\n\nKhoản nợ này sẽ bị loại trừ (trừ ra) khỏi phương trình Sức khỏe tài chính tổng thể trong bộ lọc 7 ngày và 30 ngày!`
        : `Bỏ đánh dấu nợ khó đòi cho "${member.name}"?\n\nKhoản nợ này sẽ được tính lại vào dòng tiền thu hồi ngắn hạn.`;

      if (!confirm(confirmMsg)) return;

      try {
        const res = await this.authFetch(`/api/dining/member/${memberId}/toggle-bad-debt`, {
          method: 'PATCH'
        });
        const data = await res.json();
        if (data.success) {
          this.notify(data.message || '✓ Đã cập nhật trạng thái nợ thành viên!');
          await this.fetchDashboard();
          await this.fetchProjectionHealth();
        } else {
          alert('Lỗi: ' + (data.message || data.error));
        }
      } catch (err) {
        alert('Lỗi: ' + err.message);
      }
    },

    async deleteMember(id, name) {
      if (!confirm(`Xóa thành viên "${name}" khỏi sổ?`)) return;
      try {
        const res = await this.authFetch(`/api/dining/member/${id}`, { method: 'DELETE' });
        const data = await res.json();
        if (data.success) {
          this.notify(`🗑️ Đã xóa ${name}!`);
          this.fetchDashboard();
        } else {
          alert('Lỗi: ' + (data.message || data.error));
        }
      } catch (err) {
        alert('Lỗi: ' + err.message);
      }
    },

    // ==================== LỊCH SỬ THU CHI & SAO KÊ CHI TIẾT TỪNG NGƯỜI ====================
    openMemberStatement(member) {
      if (!member) return;
      this.selectedMemberStatement = member;
      this.memberStatementFilter = 'all';

      const targetGroup = (member.group === 'both' || this.diningCategory === 'all') ? 'all' : (member.group || this.diningCategory || 'work');
      const mKeys = new Set(getMemberLookupKeysClient(targetGroup, member.personKey, member.name));
      if (targetGroup === 'all') {
        getMemberLookupKeysClient('work', member.personKey, member.name).forEach(k => mKeys.add(k));
        getMemberLookupKeysClient('family', member.personKey, member.name).forEach(k => mKeys.add(k));
      }

      // Lấy danh sách hóa đơn và nạp tiền
      let allBills = [];
      let allSettlements = [];
      if (targetGroup === 'work') {
        allBills = this.dashboard.card4_dining?.work?.bills || [];
        allSettlements = this.dashboard.card4_dining?.work?.settlements || [];
      } else if (targetGroup === 'family') {
        allBills = this.dashboard.card4_dining?.family?.bills || [];
        allSettlements = this.dashboard.card4_dining?.family?.settlements || [];
      } else {
        const wBills = this.dashboard.card4_dining?.work?.bills || [];
        const fBills = this.dashboard.card4_dining?.family?.bills || [];
        allBills = [...wBills, ...fBills];
        const wSet = this.dashboard.card4_dining?.work?.settlements || [];
        const fSet = this.dashboard.card4_dining?.family?.settlements || [];
        allSettlements = [...wSet, ...fSet];
      }

      const events = [];

      // 1. Số dư đầu kỳ
      events.push({
        id: 'opening_' + (member.id || member._id || member.name),
        date: 'Đầu kỳ',
        isoDate: '1970-01-01',
        type: 'opening',
        typeLabel: '🏁 Số dư đầu kỳ',
        title: 'Số dư chốt bàn giao ban đầu',
        amount: member.openingBalance || 0,
        direction: (member.openingBalance || 0) >= 0 ? 'in' : 'out',
        note: 'Số dư bàn giao sổ',
        accountName: ''
      });

      // 2. Các giao dịch Nạp (+) / Mượn (-) / Cấn trừ (⇄)
      allSettlements.forEach(s => {
        const isTransfer = Boolean(s.transferRef) || s.topupKind === 'transfer_in' || s.topupKind === 'transfer_out';
        // Ở chế độ xem hợp nhất 2 sổ ('all'), tự động ẩn cặp cấn trừ nội bộ (vì 2 vế vào/ra triệt tiêu 0đ)
        if (targetGroup === 'all' && isTransfer) return;

        const sKeys = getMemberLookupKeysClient(s.category || 'work', s.personKey, s.personName);
        const isMatch = sKeys.some(k => mKeys.has(k)) ||
          (targetGroup === 'all' && (normalizeMemberName(s.personName) === normalizeMemberName(member.name)));
        if (isMatch) {
          const isTopup = s.direction === 'in';
          events.push({
            id: s._id,
            rawId: String(s._id || ''),
            date: s.date,
            isoDate: s.date || (s.createdAt ? String(s.createdAt).slice(0, 10) : '1970-01-01'),
            createdAt: s.createdAt || s.updatedAt || '',
            type: isTransfer ? 'transfer' : (isTopup ? 'topup' : 'borrow'),
            typeLabel: isTransfer ? '⇄ Cấn trừ 2 sổ' : (isTopup ? '💰 Nạp tiền vào quỹ' : '💸 Mượn tiền quỹ'),
            title: isTransfer ? (s.note || 'Cấn trừ số dư 2 sổ') : (isTopup ? 'Nạp tiền vào quỹ' : 'Mượn tiền từ quỹ'),
            amount: s.amount || 0,
            direction: isTopup ? 'in' : 'out',
            note: s.note || '',
            accountName: s.accountName || ''
          });
        }
      });

      // 3. Các bữa ăn / hóa đơn đã tham gia (Ăn -)
      const memberIsOwner = Boolean(member.isOwner) || isOwnerMemberClient(member);
      allBills.forEach(b => {
        if (memberIsOwner) {
          // Với Chủ sổ: hợp nhất myShare + các split cũ gắn tên Chủ sổ thành 1 dòng chuẩn duy nhất cho mỗi hóa đơn
          let legacyAmt = 0;
          (b.splits || []).forEach(sp => {
            if (sp.isMe || normalizeMemberName(sp.personName) === 'toi') return;
            const spKeys = getMemberLookupKeysClient(b.category || 'work', sp.personKey, sp.personName);
            const isMatch = spKeys.some(k => mKeys.has(k)) || isOwnerMemberClient(sp.personName, sp.personKey);
            if (isMatch) legacyAmt += (Number(sp.amount) || 0);
          });
          const ownerTotal = b.effectiveMyShare !== undefined
            ? (Number(b.effectiveMyShare) || 0)
            : ((Number(b.myShare) || 0) + legacyAmt);
          if (ownerTotal > 0) {
            events.push({
              id: b._id + '_owner',
              rawId: String(b._id || ''),
              billId: b._id,
              date: b.date,
              isoDate: b.date || (b.createdAt ? String(b.createdAt).slice(0, 10) : '1970-01-01'),
              createdAt: b.createdAt || b.updatedAt || '',
              type: 'meal',
              typeLabel: '👑 Phần chi Chủ sổ (Đã tự trả)',
              title: b.mealTitle || 'Chi tiêu chung',
              amount: ownerTotal,
              direction: 'out',
              note: b.hasDuplicateOwnerSplit
                ? '⚠️ Hóa đơn cũ bị chia trùng 2 suất Chủ sổ — bấm Sửa hóa đơn để chia lại đúng số người'
                : (b.notes || (b.category === 'family' ? 'Quỹ Gia Đình' : 'Quỹ Ăn Nhóm')),
              accountName: b.paidAccount || ''
            });
          }
          return;
        }

        (b.splits || []).forEach(sp => {
          if (sp.isMe || normalizeMemberName(sp.personName) === 'toi') return;
          const spKeys = getMemberLookupKeysClient(b.category || 'work', sp.personKey, sp.personName);
          const isMatch = spKeys.some(k => mKeys.has(k)) ||
            (targetGroup === 'all' && (normalizeMemberName(sp.personName) === normalizeMemberName(member.name)));
          if (isMatch && (sp.amount || 0) > 0) {
            events.push({
              id: b._id + '_' + (sp.personKey || sp.personName),
              rawId: String(b._id || ''),
              billId: b._id,
              date: b.date,
              isoDate: b.date || (b.createdAt ? String(b.createdAt).slice(0, 10) : '1970-01-01'),
              createdAt: b.createdAt || b.updatedAt || '',
              type: 'meal',
              typeLabel: b.category === 'family' ? '🏠 Chi tiêu gia đình' : '🍜 Tiền ăn bữa trưa',
              title: b.mealTitle || 'Bữa ăn chung',
              amount: sp.amount || 0,
              direction: 'out',
              note: b.notes || (b.category === 'family' ? 'Quỹ Gia Đình' : 'Quỹ Ăn Nhóm'),
              accountName: b.paidAccount || ''
            });
          }
        });
      });

      // Sắp xếp thời gian tăng dần chuẩn xác theo cả Ngày (date) và Giờ tạo thực tế (createdAt / ObjectId) để tính số dư lũy kế
      events.sort((a, b) => {
        if (a.type === 'opening') return -1;
        if (b.type === 'opening') return 1;
        const dateCmp = String(a.isoDate || '').localeCompare(String(b.isoDate || ''));
        if (dateCmp !== 0) return dateCmp;
        const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
        const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
        if (timeA !== timeB) return timeA - timeB;
        return String(a.rawId || a.id || '').localeCompare(String(b.rawId || b.id || ''));
      });

      // Tính số dư lũy kế (Running Balance) sau mỗi giao dịch
      let running = 0;
      events.forEach((ev) => {
        if (ev.type === 'opening') {
          running = ev.amount;
        } else if (ev.direction === 'in') {
          running += ev.amount;
        } else {
          running -= ev.amount;
        }
        ev.balanceAfter = running;
      });

      // Đảo ngược danh sách để hiển thị giao dịch mới nhất lên đầu (cho tiện theo dõi)
      this.memberStatementHistory = [...events].reverse();
      this.modals.memberStatement = true;
    },

    get filteredMemberStatementHistory() {
      if (this.memberStatementFilter === 'all') return this.memberStatementHistory;
      if (this.memberStatementFilter === 'meals') return this.memberStatementHistory.filter(e => e.type === 'meal');
      if (this.memberStatementFilter === 'topups') return this.memberStatementHistory.filter(e => e.type === 'topup');
      if (this.memberStatementFilter === 'borrow') return this.memberStatementHistory.filter(e => e.type === 'borrow');
      if (this.memberStatementFilter === 'transfer') return this.memberStatementHistory.filter(e => e.type === 'transfer');
      return this.memberStatementHistory;
    },

    // ==================== 9. CẤU HÌNH HỆ THỐNG ====================
    openConfigModal() {
      this.configForm = {
        initialCash: this.dashboard.config?.initialCash || 3741742,
        weeklyLimit: this.dashboard.config?.weeklyLimit || 1500000
      };
      this.modals.config = true;
    },

    async submitConfig() {
      try {
        const res = await this.authFetch('/api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(this.configForm)
        });
        const data = await res.json();
        if (data.success) {
          this.notify('✓ Đã cập nhật hạn mức và số dư đầu kỳ!');
          this.modals.config = false;
          this.fetchDashboard();
        }
      } catch (err) {
        alert('Lỗi: ' + err.message);
      }
    },
    // ==================== 10. SỔ CHI TIÊU CÁ NHÂN & TIẾT KIỆM (HUB 4) ====================
    openPersonalExpenseModal(item = null, defaultType = 'fixed_bill') {
      const defaultAcc = this.defaultBankAccountName();
      if (item) {
        this.editingPersonalId = item._id || item.id;
        const resolvedType = item.type || defaultType;
        const monthEntry = resolvedType === 'fixed_bill'
          ? this.getBillMonthEntry(item, this.selectedFixedBillMonth)
          : null;
        this.personalExpenseForm = {
          title: item.title,
          category: item.category || 'streaming_tech',
          type: resolvedType,
          amount: item.amount,
          cycle: item.cycle || 'monthly',
          dueDay: item.dueDay || 5,
          status: monthEntry ? (monthEntry.status || 'pending') : (item.status || 'pending'),
          paidAccount: (monthEntry && monthEntry.paidAccount) ? monthEntry.paidAccount : (item.paidAccount || defaultAcc),
          deductFromAccount: monthEntry ? (monthEntry.deductFromAccount !== false) : (item.deductFromAccount !== false),
          notes: item.notes || ''
        };
      } else {
        this.editingPersonalId = null;
        this.personalExpenseForm = {
          title: defaultType === 'savings_deposit' ? 'Trích Tiết Kiệm Tháng mới' : '',
          category: defaultType === 'savings_deposit' ? 'savings' : 'health_fitness',
          type: defaultType,
          amount: defaultType === 'savings_deposit' ? (this.personalHub.targetSavings || 900000) : '',
          cycle: 'monthly',
          dueDay: 5,
          status: defaultType === 'savings_deposit' ? 'paid' : 'pending',
          paidAccount: defaultAcc,
          deductFromAccount: true,
          notes: ''
        };
      }
      this.modals.personalExpense = true;
    },

    async submitPersonalExpense() {
      try {
        if (!this.personalExpenseForm.title || !this.personalExpenseForm.title.trim()) {
          alert('Vui lòng nhập tên khoản chi / hóa đơn.');
          return;
        }
        const amt = Number(this.personalExpenseForm.amount);
        if (!amt || amt <= 0) {
          alert('Vui lòng nhập số tiền lớn hơn 0đ.');
          return;
        }

        const url = this.editingPersonalId ? `/api/personal/expense/${this.editingPersonalId}` : '/api/personal/expense';
        const method = this.editingPersonalId ? 'PUT' : 'POST';

        const res = await this.authFetch(url, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...this.personalExpenseForm,
            monthKey: this.selectedFixedBillMonth
          })
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.message || data.error);

        this.notify('✓ ' + (this.editingPersonalId ? 'Đã cập nhật khoản chi & đồng bộ ngân hàng!' : 'Đã thêm khoản chi cá nhân mới!'));
        this.modals.personalExpense = false;
        await this.fetchDashboard();
        await this.fetchUpcomingTransactions();
        await this.fetchProjectionHealth();
      } catch (err) {
        console.error('Lỗi lưu chi phí cá nhân:', err);
        alert('Lỗi: ' + err.message);
      }
    },

    async togglePersonalExpenseStatus(item, monthKey = null) {
      try {
        const targetMonth = monthKey || this.selectedFixedBillMonth || this.getCurrentMonthKey();
        const chosenAcc = this.getBillPaidAccountInSelectedMonth(item) || this.defaultBankAccountName();
        const res = await this.authFetch(`/api/personal/expense/${item._id || item.id}/toggle`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            monthKey: targetMonth,
            paidAccount: chosenAcc,
            deductFromAccount: true
          })
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.message || data.error);

        const newStatus = data.status || data.item?.status;
        if (newStatus === 'paid') {
          this.notify(`✓ Đã thanh toán "${item.title}" (${this.formatMonthLabel(targetMonth)}) (-${this.formatVND(item.amount)} từ ${chosenAcc}) & đồng bộ Dự Chi + Sổ Giao Dịch!`);
        } else {
          this.notify(`↩️ Đã hoàn tác "${item.title}" (${this.formatMonthLabel(targetMonth)}) về Chờ Thanh Toán (+${this.formatVND(item.amount)} hoàn lại ${chosenAcc})!`);
        }
        await this.fetchDashboard();
        await this.fetchUpcomingTransactions();
        await this.fetchProjectionHealth();
      } catch (err) {
        alert('Lỗi: ' + err.message);
      }
    },

    async changePersonalExpenseAccount(item, newAccount) {
      if (!item || !newAccount) return;
      try {
        const res = await this.authFetch(`/api/personal/expense/${item._id || item.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            monthKey: this.selectedFixedBillMonth,
            paidAccount: newAccount,
            deductFromAccount: true
          })
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.message || data.error);

        this.notify(`✓ Đã chuyển nguồn thanh toán "${item.title}" sang ${newAccount}!`);
        await this.fetchDashboard();
        await this.fetchUpcomingTransactions();
        await this.fetchProjectionHealth();
      } catch (err) {
        alert('Lỗi: ' + err.message);
      }
    },

    async deletePersonalExpense(id, title) {
      if (!confirm(`Xóa khoản chi "${title}" khỏi Sổ Cá Nhân?\n(Nếu khoản chi đã thanh toán, số tiền sẽ tự động hoàn lại vào tài khoản ngân hàng)`)) return;
      try {
        const res = await this.authFetch(`/api/personal/expense/${id}`, { method: 'DELETE' });
        const data = await res.json();
        if (data.success) {
          this.notify('🗑️ ' + (data.message || 'Đã xóa khoản chi cá nhân!'));
          await this.fetchDashboard();
          await this.fetchUpcomingTransactions();
          await this.fetchProjectionHealth();
        } else {
          alert('Lỗi: ' + (data.message || data.error));
        }
      } catch (err) {
        alert('Lỗi hệ thống: ' + err.message);
      }
    },

    openPersonalConfigModal() {
      this.personalConfigForm = {
        hub4MonthlyBudget: this.personalHub.monthlyBudget || 6000000,
        savingsRate: this.personalHub.savingsRate || 15,
        weeklyLimit: this.personalHub.weeklyLimit || 1500000
      };
      this.modals.personalConfig = true;
    },

    async submitPersonalConfig() {
      try {
        const res = await this.authFetch('/api/personal/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(this.personalConfigForm)
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.message || data.error);

        this.notify('⚙️ Đã cập nhật hạn mức phân bổ Hub 4 thành công!');
        this.modals.personalConfig = false;
        await this.fetchDashboard();
      } catch (err) {
        alert('Lỗi: ' + err.message);
      }
    },

    // ==================== DỰ BÁO DÒNG TIỀN TƯƠNG LAI (UPCOMING CASH FLOW) ====================
    async fetchUpcomingTransactions() {
      try {
        this.upcomingLoading = true;
        const res = await this.authFetch('/api/upcoming');
        const data = await res.json();
        if (data.success) {
          this.upcomingList = data.upcoming || [];
        }
      } catch (err) {
        console.error('Lỗi nạp dự báo dòng tiền:', err);
      } finally {
        this.upcomingLoading = false;
      }
    },

    // BUG 1 & BUG 2: Nạp dữ liệu Sức khỏe tài chính & toán hạng dự báo đồng bộ từ Backend
    async fetchProjectionHealth(range = null, customStart = null, customEnd = null) {
      try {
        const chosenRange = range || this.upcomingFilterRange || 'all';
        let url = `/api/projection-health?range=${chosenRange}`;
        if (chosenRange === 'custom') {
          const s = customStart || this.upcomingCustomStart;
          const e = customEnd || this.upcomingCustomEnd;
          if (s) url += `&startDate=${encodeURIComponent(s)}`;
          if (e) url += `&endDate=${encodeURIComponent(e)}`;
        }
        const res = await this.authFetch(url);
        const data = await res.json();
        if (data.success) {
          this.projectionHealth = data;
        }
      } catch (err) {
        console.error('Lỗi nạp dự báo sức khỏe tài chính:', err);
      }
    },

    // Bộ lọc thời gian đồng bộ lập tức cho Banner, 4 Hubs và danh sách
    async setTimeFilter(range) {
      this.upcomingFilterRange = range;
      if (range === 'custom') {
        if (!this.upcomingCustomStart) {
          this.upcomingCustomStart = new Date().toISOString().slice(0, 10);
        }
        if (!this.upcomingCustomEnd) {
          const d = new Date();
          d.setDate(d.getDate() + 14);
          this.upcomingCustomEnd = d.toISOString().slice(0, 10);
        }
      }
      await this.fetchProjectionHealth(range, this.upcomingCustomStart, this.upcomingCustomEnd);
    },

    async applyCustomDateFilter() {
      if (!this.upcomingCustomStart && !this.upcomingCustomEnd) {
        this.notify('⚠️ Vui lòng chọn mốc ngày cần lọc');
        return;
      }
      if (this.upcomingCustomStart && this.upcomingCustomEnd && this.upcomingCustomStart > this.upcomingCustomEnd) {
        this.notify('⚠️ Ngày bắt đầu không thể sau ngày kết thúc');
        return;
      }
      this.upcomingFilterRange = 'custom';
      await this.fetchProjectionHealth('custom', this.upcomingCustomStart, this.upcomingCustomEnd);
    },

    editUpcomingTransaction(item) {
      if (!item) return;
      if (item.isSupplierDebt) {
        const sup = (this.dashboard?.supplierPot?.suppliers || []).find(s => String(s._id) === String(item.supplierDebtId));
        if (sup) {
          this.openSupplierModal(sup);
        } else {
          alert('Khoản nợ NCC này được đồng bộ từ Hũ Tiền Hàng Nợ Từng NCC.');
        }
        return;
      }
      if (item.isFixedBill) {
        const bill = (this.fixedBills || []).find(b => String(b._id || b.id) === String(item.fixedBillId));
        if (bill) {
          if (item.monthKey) this.selectedFixedBillMonth = item.monthKey;
          this.openPersonalExpenseModal(bill, 'fixed_bill');
        } else {
          alert('Khoản hóa đơn cố định này được đồng bộ từ Sổ Chi Tiêu Cá Nhân (Hub 4).');
        }
        return;
      }
      if (item.isPersonalDebt) {
        const debt = (this.dashboard?.allDebts || []).find(d => String(d._id) === String(item.personalDebtId));
        if (debt) {
          this.openDebtModal(debt);
        } else {
          alert('Khoản nợ có thời hạn này được đồng bộ từ Sổ Nợ 2 Chiều.');
        }
        return;
      }

      this.editingUpcomingId = item._id;
      this.upcomingForm = {
        type: item.type || 'expense',
        amount: Number(item.amount) || '',
        title: item.title || '',
        date: item.date || new Date().toISOString().slice(0, 10),
        hubRole: item.hubRole || 'hub1_income',
        accountName: item.accountName || '',
        notes: item.notes || ''
      };

      const formEl = document.getElementById('upcoming-form-panel');
      if (formEl) {
        formEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    },

    cancelEditUpcoming() {
      this.editingUpcomingId = null;
      this.upcomingForm = {
        type: 'expense',
        amount: '',
        title: '',
        date: new Date().toISOString().slice(0, 10),
        hubRole: 'hub1_income',
        accountName: '',
        notes: ''
      };
    },

    async submitUpcomingTransaction() {
      if (!this.upcomingForm.title || !this.upcomingForm.title.trim()) {
        this.notify('⚠️ Vui lòng nhập tên khoản mục dự kiến');
        return;
      }
      const amount = Number(this.upcomingForm.amount);
      if (!amount || amount <= 0) {
        this.notify('⚠️ Vui lòng nhập số tiền dự kiến hợp lệ (> 0)');
        return;
      }
      if (!this.upcomingForm.date) {
        this.notify('⚠️ Vui lòng chọn ngày dự kiến thực hiện');
        return;
      }

      const isEditing = Boolean(this.editingUpcomingId);
      const url = isEditing ? `/api/upcoming/${this.editingUpcomingId}` : '/api/upcoming';
      const method = isEditing ? 'PUT' : 'POST';

      try {
        const res = await this.authFetch(url, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: this.upcomingForm.title.trim(),
            amount: amount,
            type: this.upcomingForm.type,
            date: this.upcomingForm.date,
            hubRole: this.upcomingForm.hubRole,
            accountName: this.upcomingForm.accountName || '',
            notes: this.upcomingForm.notes ? this.upcomingForm.notes.trim() : ''
          })
        });
        const data = await res.json();
        if (data.success) {
          this.notify(
            isEditing
              ? '✓ Đã cập nhật khoản ' + (this.upcomingForm.type === 'income' ? 'Dự Thu' : 'Dự Chi') + ' thành công!'
              : '✓ Đã ghi nhận khoản ' + (this.upcomingForm.type === 'income' ? 'Dự Thu' : 'Dự Chi') + ' vào bảng dự báo!'
          );
          this.editingUpcomingId = null;
          this.upcomingForm.title = '';
          this.upcomingForm.amount = '';
          this.upcomingForm.accountName = '';
          this.upcomingForm.notes = '';
          await this.fetchUpcomingTransactions();
          await this.fetchProjectionHealth();
          await this.fetchDashboard();
        } else {
          this.notify('❌ ' + (data.message || data.error || 'Lỗi lưu dự báo'));
        }
      } catch (err) {
        this.notify('❌ Lỗi hệ thống: ' + err.message);
      }
    },

    openCompleteUpcomingModal(item) {
      if (!item) return;
      if (item.isSupplierDebt || String(item._id).startsWith('supplier_debt_')) {
        this.paySupplierDebtFromTimeline(item);
        return;
      }
      const defaultAcc = item.accountName || (this.dashboard?.accounts?.list && this.dashboard.accounts.list.find(a => !a.isLockedVault)?.name) || '';
      this.upcomingCompleteModal = {
        id: item._id,
        title: item.title || '',
        type: item.type || 'expense',
        amount: Number(item.amount) || 0,
        hubRole: item.hubRole || 'hub1_income',
        accountName: defaultAcc,
        syncToAccount: true,
        impactsWeeklyLimit: false,
        date: new Date().toISOString().slice(0, 10),
        note: item.notes || '',
        loading: false
      };
      this.modals.upcomingComplete = true;
    },

    async confirmCompleteUpcoming() {
      if (this.upcomingCompleteModal.loading) return;
      const modal = this.upcomingCompleteModal;
      const finalAmt = this.parseVND(modal.amount);
      if (finalAmt <= 0) {
        alert('Vui lòng nhập số tiền hợp lệ lớn hơn 0đ!');
        return;
      }
      const cleanAcc = (modal.accountName || '').trim();
      const effectiveSync = Boolean(modal.syncToAccount && cleanAcc);
      if (modal.type === 'expense' && effectiveSync) {
        const accObj = this.getAccountByName(cleanAcc);
        if (accObj && accObj.isLockedVault) {
          const ok = confirm(`🔒 CẢNH BÁO KÉT ĐÓNG BĂNG!\n\nBạn đang trích ${this.formatVND(finalAmt)} cho "${modal.title}" TỪ tài khoản Két Đóng Băng "${cleanAcc}".\n\nBạn có chắc chắn muốn tiếp tục không?`);
          if (!ok) return;
        }
      }

      modal.loading = true;
      try {
        const res = await this.authFetch(`/api/upcoming/${modal.id}/complete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            accountName: effectiveSync ? cleanAcc : '',
            syncToAccount: effectiveSync,
            amount: finalAmt,
            date: modal.date,
            hubRole: modal.hubRole,
            impactsWeeklyLimit: modal.impactsWeeklyLimit,
            note: modal.note
          })
        });
        const data = await res.json();
        if (data.success) {
          this.modals.upcomingComplete = false;
          if (String(this.editingUpcomingId) === String(modal.id)) {
            this.cancelEditUpcoming();
          }
          this.notify('✓ ' + (data.message || 'Đã hoàn tất & hạch toán vào ngân hàng!'));
          await this.fetchUpcomingTransactions();
          await this.fetchProjectionHealth();
          await this.fetchDashboard();
        } else {
          alert('Lỗi: ' + (data.message || data.error));
        }
      } catch (err) {
        alert('Lỗi hệ thống: ' + err.message);
      } finally {
        modal.loading = false;
      }
    },

    async deleteUpcomingTransaction(id, isMarkAsDone = false) {
      if (String(id).startsWith('supplier_debt_')) {
        alert('Khoản nợ NCC này được đồng bộ tự động từ danh sách Nhà Cung Cấp theo ngày đến hạn (dueDate).\n\nĐể tất toán hoặc điều chỉnh, vui lòng sử dụng nút "Trả nợ" hoặc "Sửa" trong mục Hũ Tiền Hàng Nợ Từng NCC.');
        return;
      }
      if (isMarkAsDone) {
        const item = (this.upcomingList || []).find(x => String(x._id) === String(id));
        if (item) {
          this.openCompleteUpcomingModal(item);
          return;
        }
      }
      if (!confirm('Bạn có chắc chắn muốn xóa khoản dự kiến này khỏi danh sách?')) return;

      try {
        const res = await this.authFetch(`/api/upcoming/${id}`, {
          method: 'DELETE'
        });
        const data = await res.json();
        if (data.success) {
          if (String(this.editingUpcomingId) === String(id)) {
            this.cancelEditUpcoming();
          }
          this.notify('🗑️ Đã xóa khoản dự kiến!');
          await this.fetchUpcomingTransactions();
          await this.fetchProjectionHealth();
          await this.fetchDashboard();
        } else {
          this.notify('❌ ' + (data.message || data.error || 'Lỗi'));
        }
      } catch (err) {
        this.notify('❌ Lỗi hệ thống: ' + err.message);
      }
    },

    paySupplierDebtFromTimeline(item) {
      const sup = (this.dashboard?.supplierPot?.suppliers || []).find(s => String(s._id) === String(item.supplierDebtId));
      if (sup) {
        this.paySupplierPrompt(sup);
      } else {
        alert('Không tìm thấy NCC này trong bộ nhớ tạm, hệ thống đang đồng bộ lại dữ liệu...');
        this.fetchDashboard();
      }
    },

    // ==================== CÔNG THỨC CHUẨN: SỨC KHỎE TÀI CHÍNH DỰ KIẾN (COMPUTED REAL-TIME) ====================
    // BUG 1 & BUG 2: Đồng bộ 100% từ Backend Projection Health Engine
    // [Sức khỏe tài chính tổng thể] = [Tiền mặt thực tế] - [Hũ NCC] + [Quỹ nợ tôi] - [Dư quỹ ăn tôi nợ] + [Dự thu] - [Dự chi]
    get overallFinancialHealth() {
      if (this.projectionHealth) {
        return {
          totalActualCash: this.projectionHealth.operands?.actualCash || 0,
          supplierDebt: this.projectionHealth.operands?.supplierDebt || 0,
          futureSupplierDebt: this.projectionHealth.operands?.futureSupplierDebt || 0,
          totalAllSupplierDebt: this.projectionHealth.operands?.totalAllSupplierDebt || 0,
          diningReceivable: this.projectionHealth.operands?.diningReceivable || 0,
          diningPayable: this.projectionHealth.operands?.diningPayable || 0,
          totalUpcomingIncome: this.projectionHealth.operands?.upcomingIncome || 0,
          totalUpcomingExpense: this.projectionHealth.operands?.upcomingExpense || 0,
          badDebtExcluded: this.projectionHealth.operands?.badDebtExcluded || 0,
          totalDebtReceivable: this.projectionHealth.operands?.totalDebtReceivable || 0,
          collectibleDebtReceivable: this.projectionHealth.operands?.collectibleDebtReceivable || 0,
          badDebtCount: this.projectionHealth.operands?.badDebtCount || 0,
          debtCount: this.projectionHealth.operands?.debtCount ?? this.dashboard?.card4_dining?.combined?.debtCount ?? 0,
          surplusCount: this.projectionHealth.operands?.surplusCount ?? this.dashboard?.card4_dining?.combined?.surplusCount ?? 0,
          cashLayers: this.projectionHealth.operands?.cashLayers || this.dashboard?.card1_cash?.cashLayers || {
            lockedVaultCash: 0,
            lockedVaultCount: 0,
            lockedVaultNames: [],
            operatingCash: this.projectionHealth.operands?.actualCash || 0,
            personalSpendCash: 0,
            operatingObligations: 0,
            operatingCushion: 0,
            totalOutsideReceivables: 0
          },
          projectedBalance: this.projectionHealth.totalHealth ?? this.projectionHealth.projectedBalance ?? 0,
          totalHealth: this.projectionHealth.totalHealth ?? 0,
          isDeficit: Boolean(this.projectionHealth.isDeficit),
          earliestDeficitDate: this.projectionHealth.earliestDeficitDate,
          earliestDeficitAmount: this.projectionHealth.earliestDeficitAmount || 0,
          range: this.projectionHealth.range || 'all',
          rangeLabel: this.projectionHealth.rangeLabel || ''
        };
      }

      const totalActualCash = Number(this.dashboard?.card1_cash?.totalCash || 0);
      const supplierDebt = Number(this.dashboard?.supplierPot?.totalAmount || 0);
      const diningReceivable = Number(this.dashboard?.card4_dining?.combined?.totalDebtReceivable || 0);
      const diningPayable = Number(this.dashboard?.card4_dining?.combined?.totalSurplusFund || 0);
      const projectedBalance = totalActualCash - supplierDebt + diningReceivable - diningPayable;

      return {
        totalActualCash,
        supplierDebt,
        diningReceivable,
        diningPayable,
        debtCount: this.dashboard?.card4_dining?.combined?.debtCount || 0,
        surplusCount: this.dashboard?.card4_dining?.combined?.surplusCount || 0,
        cashLayers: this.dashboard?.card1_cash?.cashLayers || {
          lockedVaultCash: 0,
          lockedVaultCount: 0,
          lockedVaultNames: [],
          operatingCash: totalActualCash,
          personalSpendCash: 0,
          operatingObligations: supplierDebt + diningPayable,
          operatingCushion: totalActualCash - supplierDebt - diningPayable,
          totalOutsideReceivables: diningReceivable
        },
        totalUpcomingIncome: 0,
        totalUpcomingExpense: 0,
        projectedBalance,
        totalHealth: projectedBalance,
        isDeficit: projectedBalance < 0,
        earliestDeficitDate: null,
        earliestDeficitAmount: 0,
        range: 'all',
        rangeLabel: 'Toàn bộ thời gian'
      };
    },

    isOrderArchived(o) {
      if (!o) return false;
      return Boolean(o.customerPaid) && (Boolean(o.supplierPaid) || (Number(o.costPrice) || 0) <= 0);
    },

    get serviceOrdersSummary() {
      const orders = this.dashboard?.allOrders || [];
      const unpaidCustomers = orders.filter(o => !o.customerPaid);
      const unpaidSuppliers = orders.filter(o => !o.supplierPaid && (Number(o.costPrice) || 0) > 0);
      const archivedOrders = orders.filter(o => this.isOrderArchived(o));
      const activeOrders = orders.filter(o => !this.isOrderArchived(o));
      
      const totalCustomerUnpaid = unpaidCustomers.reduce((sum, o) => sum + (Number(o.salePrice) || 0), 0);
      const totalSupplierUnpaid = unpaidSuppliers.reduce((sum, o) => sum + (Number(o.costPrice) || 0), 0);
      const totalProfit = orders.reduce((sum, o) => sum + ((Number(o.salePrice) || 0) - (Number(o.costPrice) || 0)), 0);
      const archivedRevenue = archivedOrders.reduce((sum, o) => sum + (Number(o.salePrice) || 0), 0);
      const archivedCost = archivedOrders.reduce((sum, o) => sum + (Number(o.costPrice) || 0), 0);
      const archivedProfit = archivedRevenue - archivedCost;

      return {
        totalCustomerUnpaid,
        countCustomerUnpaid: unpaidCustomers.length,
        totalSupplierUnpaid,
        countSupplierUnpaid: unpaidSuppliers.length,
        totalProfit,
        totalOrders: orders.length,
        countActive: activeOrders.length,
        countArchived: archivedOrders.length,
        archivedRevenue,
        archivedCost,
        archivedProfit
      };
    },

    get serviceOrderArchiveMonths() {
      const months = new Set();
      (this.dashboard?.allOrders || []).forEach(o => {
        if (this.isOrderArchived(o) && o.date && String(o.date).length >= 7) {
          months.add(String(o.date).slice(0, 7));
        }
      });
      return Array.from(months).sort((a, b) => b.localeCompare(a));
    },

    get filteredServiceOrders() {
      let list = [...(this.dashboard?.allOrders || [])];

      if (this.serviceOrderCustomerFilter) {
        list = list.filter(o => this.normalizeKey(o.customerKey || o.customerName) === this.serviceOrderCustomerFilter);
      }
      
      if (this.serviceOrderFilter === 'active') {
        list = list.filter(o => !this.isOrderArchived(o));
      } else if (this.serviceOrderFilter === 'unpaid_customer') {
        list = list.filter(o => !o.customerPaid);
      } else if (this.serviceOrderFilter === 'unpaid_supplier') {
        list = list.filter(o => !o.supplierPaid && (Number(o.costPrice) || 0) > 0);
      } else if (this.serviceOrderFilter === 'archived' || this.serviceOrderFilter === 'completed') {
        list = list.filter(o => this.isOrderArchived(o));
        if (this.serviceOrderArchiveMonth) {
          list = list.filter(o => String(o.date || '').startsWith(this.serviceOrderArchiveMonth));
        }
      }

      if (this.serviceOrderSearch && this.serviceOrderSearch.trim()) {
        const q = this.serviceOrderSearch.trim().toLowerCase();
        list = list.filter(o => 
          (o.customerName && o.customerName.toLowerCase().includes(q)) ||
          (o.serviceName && o.serviceName.toLowerCase().includes(q)) ||
          (o.supplierName && o.supplierName.toLowerCase().includes(q)) ||
          (o.note && o.note.toLowerCase().includes(q))
        );
      }

      return list;
    },

    getHubDisplayName(hubRole) {
      const map = {
        hub1_income: 'Hub 1: Thu Nhập & Kinh Doanh',
        hub2_dining: 'Hub 2: Quỹ Ứng Ăn Nhóm',
        hub3_family: 'Hub 3: Quỹ Gia Đình (6 người)',
        hub4_personal: 'Hub 4: Cá Nhân & Tiết Kiệm'
      };
      return map[hubRole] || hubRole;
    },

    getHubCurrentAvailableBalance(hubRole, forProjection = false) {
      if (hubRole === 'hub1_income') {
        if (forProjection) {
          // Khi chạy Timeline Dự báo Dòng tiền tương lai (Accounts Payable Aging):
          // Khởi đầu từ số dư tiền thực tế hiện tại của Hub 1.
          // Các khoản nợ NCC sẽ tự động được trừ đi khi mốc thời gian trượt qua ngày dueDate!
          return this.dashboard?.accounts?.hubs?.hub1_income?.balance || 0;
        }
        // Tiền thật sự khả dụng của Hub 1 (đã trừ nợ NCC tức thì)
        return (this.dashboard?.card1_cash?.spendableCash !== undefined)
          ? this.dashboard.card1_cash.spendableCash
          : (this.dashboard?.accounts?.hubs?.hub1_income?.balance || 0);
      }
      return this.dashboard?.accounts?.hubs?.[hubRole]?.balance || 0;
    },

    // BUG 1 & BUG 2: Đọc trực tiếp từ Backend Projection Engine (đồng bộ 100% với mốc thời gian lọc)
    getProjectedBalanceForHub(hubRole) {
      if (this.projectionHealth?.hubs?.[hubRole]) {
        return this.projectionHealth.hubs[hubRole];
      }
      const rawCash = this.dashboard?.accounts?.hubs?.[hubRole]?.balance || 0;
      const supplierDebt = (hubRole === 'hub1_income') ? Number(this.dashboard?.supplierPot?.totalAmount || 0) : 0;
      const currentBalance = (hubRole === 'hub1_income') ? (rawCash - supplierDebt) : rawCash;
      return {
        hubRole,
        hubName: this.getHubDisplayName(hubRole),
        rawCash,
        supplierDebt,
        currentBalance,
        totalIncome: 0,
        totalExpense: 0,
        projectedBalance: currentBalance,
        isDeficit: currentBalance < 0,
        earliestDeficitDate: null,
        earliestDeficitAmount: 0,
        itemCount: 0
      };
    },

    // Trả về danh sách cảnh báo thiếu hụt thanh khoản cho các Hub bị âm
    getProjectedAlerts() {
      if (this.projectionHealth?.alerts) {
        return this.projectionHealth.alerts;
      }
      const hubs = ['hub1_income', 'hub2_dining', 'hub3_family', 'hub4_personal'];
      return hubs
        .map(h => this.getProjectedBalanceForHub(h))
        .filter(s => s.isDeficit);
    },

    // Danh sách dự kiến có lọc theo khoảng thời gian và Hub
    getFilteredUpcomingTransactions() {
      let list = [...(this.upcomingList || [])];

      if (this.upcomingFilterHub && this.upcomingFilterHub !== 'all') {
        list = list.filter(it => it.hubRole === this.upcomingFilterHub);
      }

      const today = new Date();
      today.setHours(0, 0, 0, 0);
      const todayStr = today.toISOString().slice(0, 10);

      if (this.upcomingFilterRange === '7days') {
        const d7 = new Date(today);
        d7.setDate(d7.getDate() + 7);
        const d7Str = d7.toISOString().slice(0, 10);
        list = list.filter(it => it.date >= todayStr && it.date <= d7Str);
      } else if (this.upcomingFilterRange === '30days') {
        const d30 = new Date(today);
        d30.setDate(d30.getDate() + 30);
        const d30Str = d30.toISOString().slice(0, 10);
        list = list.filter(it => it.date >= todayStr && it.date <= d30Str);
      } else if (this.upcomingFilterRange === 'custom') {
        const s = this.upcomingCustomStart;
        const e = this.upcomingCustomEnd;
        if (s && e) {
          list = list.filter(it => it.date >= s && it.date <= e);
        } else if (s) {
          list = list.filter(it => it.date >= s);
        } else if (e) {
          list = list.filter(it => it.date <= e);
        }
      }

      return list.sort((a, b) => {
        const dateCmp = (a.date || '').localeCompare(b.date || '');
        if (dateCmp !== 0) return dateCmp;
        const rankA = a.type === 'income' ? 0 : 1;
        const rankB = b.type === 'income' ? 0 : 1;
        if (rankA !== rankB) return rankA - rankB;
        return new Date(a.createdAt || 0) - new Date(b.createdAt || 0);
      });
    }
  };
}
