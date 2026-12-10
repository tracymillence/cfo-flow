require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const path = require('path');

const Config = require('./models/Config');
const Income = require('./models/Income');
const ServiceOrder = require('./models/ServiceOrder');
const Customer = require('./models/Customer');
const DiningLedger = require('./models/DiningLedger');
const DiningMember = require('./models/DiningMember');
const DiningSettlement = require('./models/DiningSettlement');
const Debt = require('./models/Debt');
const Account = require('./models/Account');
const SupplierDebt = require('./models/SupplierDebt');
const CashflowReminder = require('./models/CashflowReminder');
const Transaction = require('./models/Transaction');
const PersonalExpense = require('./models/PersonalExpense');
const User = require('./models/User');
const CorrectionRequest = require('./models/CorrectionRequest');
const UpcomingTransaction = require('./models/UpcomingTransaction');
const { validateTransaction } = require('./middlewares/validateTransaction');
const { validateSupplierDebt } = require('./middlewares/validateSupplierDebt');
const safeMath = require('./utils/math.util');
const { getUnifiedFeed } = require('./services/unifiedFeed.service');
const { calculateWeeklySpeedometerAgg, getVietnamWeekRange } = require('./services/speedometer.service');

const app = express();
const PORT = process.env.PORT || 10000;
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017/cfo_flow_db';
let lastMongoError = null;

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Serve static frontend from /public
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    }
  }
}));

// Helper string normalizer
function normalizeKey(str) {
  if (!str) return '';
  return str.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().replace(/\s+/g, ' ');
}

function escapeRegex(str) {
  if (!str) return '';
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Tự động gộp các bản ghi nhà cung cấp trùng lặp theo tên/key và chuẩn hóa key
async function mergeDuplicateSuppliers() {
  try {
    if (mongoose.connection.readyState !== 1) return;
    const SupplierDebt = require('./models/SupplierDebt');
    const ServiceOrder = require('./models/ServiceOrder');
    const allSuppliers = await SupplierDebt.find();

    const grouped = {};
    for (const sup of allSuppliers) {
      const key = normalizeKey(sup.supplierName);
      if (!key) continue;
      if (!grouped[key]) grouped[key] = [];
      grouped[key].push(sup);
    }

    for (const key of Object.keys(grouped)) {
      const list = grouped[key];
      const primary = list[0];
      let needsSave = false;
      if (primary.supplierKey !== key) {
        primary.supplierKey = key;
        needsSave = true;
      }

      if (list.length > 1) {
        console.log(`Đang gộp ${list.length} bản ghi NCC trùng lặp cho: "${primary.supplierName}"...`);
        for (let i = 1; i < list.length; i++) {
          const dup = list[i];
          primary.remainingAmount = (primary.remainingAmount || 0) + (dup.remainingAmount || 0);
          if (!primary.phone && dup.phone) primary.phone = dup.phone;
          if (!primary.bankInfo && dup.bankInfo) primary.bankInfo = dup.bankInfo;
          if (!primary.notes && dup.notes) primary.notes = dup.notes;
          await SupplierDebt.findByIdAndDelete(dup._id);
        }
        needsSave = true;
      }

      if (needsSave) {
        await primary.save();
      }

      // Đảm bảo các đơn hàng liên quan đồng bộ đúng tên và key chuẩn
      await ServiceOrder.updateMany(
        { 
          $or: [
            { supplierKey: key },
            { supplierName: { $regex: new RegExp(`^${escapeRegex(primary.supplierName.trim())}$`, 'i') } }
          ]
        },
        { 
          $set: { 
            supplierKey: key,
            supplierName: primary.supplierName 
          } 
        }
      );
    }

    // Đồng bộ cờ boolean customerPaid & supplierPaid trên các đơn hàng cũ
    await ServiceOrder.updateMany(
      { customerPaymentStatus: 'completed', customerPaid: { $ne: true } },
      { $set: { customerPaid: true } }
    );
    await ServiceOrder.updateMany(
      { supplierPaymentStatus: 'completed', supplierPaid: { $ne: true } },
      { $set: { supplierPaid: true } }
    );

    // Đồng bộ chính xác Tổng nợ trong hũ NCC theo tổng các đơn hàng lẻ của từng NCC
    const allCurrentSups = await SupplierDebt.find();
    for (const s of allCurrentSups) {
      await reconcileSupplierDebtFromOrders(s.supplierName, s.supplierKey);
      // Tự động phục hồi lịch sử trả nợ cho các NCC độc lập đã có paidAmount > 0 nhưng chưa có paymentHistory
      const freshSup = await SupplierDebt.findById(s._id);
      if (freshSup && (freshSup.paidAmount || 0) > 0 && (!freshSup.paymentHistory || freshSup.paymentHistory.length === 0)) {
        const orderCount = await ServiceOrder.countDocuments({ supplierKey: freshSup.supplierKey });
        if (orderCount === 0) {
          freshSup.paymentHistory = [{
            amount: freshSup.paidAmount,
            date: (freshSup.updatedAt || new Date()).toISOString().slice(0, 10),
            accountName: '',
            deductFromAccount: false,
            appliedToOrders: false,
            note: 'Khoản trả nợ đã nhập (bấm "Chọn Ngân Hàng" để trừ số dư & ghi Sổ Giao Dịch)'
          }];
          await freshSup.save();
        }
      }
    }

    // Tự động chuẩn hóa monthlyHistory cho các Hóa Đơn Cố Định (PersonalExpense) đã thanh toán
    const PersonalExpense = require('./models/PersonalExpense');
    const allPersonal = await PersonalExpense.find();
    const curVnMonth = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date()).slice(0, 7);
    for (const pe of allPersonal) {
      if (pe.status === 'paid' && (!pe.monthlyHistory || pe.monthlyHistory.length === 0)) {
        const mk = (pe.paidDate && pe.paidDate.length >= 7) ? pe.paidDate.slice(0, 7) : curVnMonth;
        pe.monthlyHistory = [{
          monthKey: mk,
          status: 'paid',
          amount: Number(pe.amount) || 0,
          paidDate: pe.paidDate || `${mk}-01`,
          paidAccount: pe.paidAccount || 'Vietcombank',
          deductFromAccount: pe.deductFromAccount !== false,
          accountSynced: Boolean(pe.accountSynced)
        }];
        await pe.save();
      }
    }
  } catch (err) {
    console.error('Lỗi khi gộp NCC trùng lặp:', err.message);
  }
}

// Đảm bảo index unique tách biệt giữa group và personKey, dọn dẹp các index rác cũ
async function ensureCleanIndexes() {
  try {
    if (mongoose.connection.readyState !== 1) return;
    const db = mongoose.connection.db;

    // 1. diningmembers: bỏ personKey_1 cũ
    const dmCol = db.collection('diningmembers');
    const dmIndexes = await dmCol.indexes();
    if (dmIndexes.some(i => i.name === 'personKey_1')) {
      console.log('Đang loại bỏ index cũ personKey_1...');
      await dmCol.dropIndex('personKey_1');
      console.log('Đã loại bỏ personKey_1 thành công.');
    }
    await dmCol.createIndex({ group: 1, personKey: 1 }, { unique: true });

    // 2. supplierdebts: loại bỏ index cũ id_1 gây lỗi E11000 dup key: { id: null }
    const supCol = db.collection('supplierdebts');
    const supIndexes = await supCol.indexes();
    if (supIndexes.some(i => i.name === 'id_1')) {
      console.log('Đang loại bỏ index cũ id_1 trên supplierdebts...');
      await supCol.dropIndex('id_1');
      console.log('Đã loại bỏ index id_1 trên supplierdebts thành công.');
    }

    // 3. Quét các collections khác nếu có index id_1 rác tương tự
    const checkCols = ['debts', 'accounts', 'cashflowreminders', 'incomes', 'personalexpenses', 'upcoming_transactions'];
    for (const cName of checkCols) {
      try {
        const c = db.collection(cName);
        const idxs = await c.indexes();
        if (idxs.some(i => i.name === 'id_1')) {
          console.log(`Đang loại bỏ index rác id_1 trên ${cName}...`);
          await c.dropIndex('id_1');
        }
      } catch (_) {}
    }

    // 4. Gộp NCC trùng lặp
    await mergeDuplicateSuppliers();
  } catch (e) {
    // Không làm gián đoạn nếu index đã tồn tại
  }
}

// Auto-reconnect helper
async function ensureMongoConnected() {
  if (mongoose.connection.readyState === 1) return true;
  try {
    await mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 8000 });
    console.log('✓ Kết nối MongoDB Atlas thành công!');
    lastMongoError = null;
    await ensureCleanIndexes();
    await seedDefaultData(false);
    await backfillMemberIds();
    return true;
  } catch (err) {
    lastMongoError = err;
    console.error('❌ Lỗi kết nối MongoDB:', err.message);
    return false;
  }
}

// Auto-reconnect middleware for all API calls
app.use('/api', async (req, res, next) => {
  if (mongoose.connection.readyState !== 1) {
    await ensureMongoConnected();
  }
  next();
});

// ==================== CORE FINANCIAL ENGINE & GUARDS ====================

// BUG 3 (Financial Isolation): Thấu chi nội bộ (Supplier Float)
// Cờ usingSupplierFloat CHỈ ÁP DỤNG cho các khoản chi thuộc Hub 1 (Thu Nhập & Kinh Doanh) vì nợ NCC gắn liền với kinh doanh.
// Dòng tiền Hub 4 (Cá nhân), Hub 2 (Quỹ ăn), Hub 3 (Gia đình) tách biệt hoàn toàn, tuyệt đối không chạm vào vốn NCC.
async function isUsingSupplierFloat(amountToSpend, hubRole = 'hub1_income', session = null) {
  if (hubRole !== 'hub1_income') return false;

  const parsedAmount = Number(amountToSpend);
  if (isNaN(parsedAmount) || parsedAmount <= 0) return false;

  // Lấy số dư thực tế các tài khoản thuộc Hub 1 (hoặc toàn bộ nếu chưa phân bổ)
  const hub1Accounts = await Account.aggregate([
    { $match: { hubRole: 'hub1_income' } },
    { $group: { _id: null, totalCash: { $sum: '$balance' } } }
  ]).session(session);

  let hub1Cash = hub1Accounts.length > 0 ? hub1Accounts[0].totalCash : 0;
  if (!hub1Accounts.length) {
    const [allCash] = await Account.aggregate([
      { $group: { _id: null, totalCash: { $sum: '$balance' } } }
    ]).session(session);
    hub1Cash = allCash ? allCash.totalCash : 0;
  }

  const [debtResult] = await SupplierDebt.aggregate([
    { $group: { _id: null, totalDebt: { $sum: '$remainingAmount' } } }
  ]).session(session);

  const totalSupplierDebt = debtResult ? debtResult.totalDebt : 0;
  const spendableCashHub1 = hub1Cash - totalSupplierDebt;

  // Chỉ báo động thấu chi nếu số dư khả dụng của Hub 1 không đủ chi trả khoản chi kinh doanh này
  return spendableCashHub1 < parsedAmount;
}

// Giữ lại hàm tương thích ngược
async function checkSpendableCashBlock(amountToSpend, hubRole = 'hub1_income', session = null) {
  return await isUsingSupplierFloat(amountToSpend, hubRole, session);
}

// ISSUE 4: Atomic Account Balance Update using MongoDB $inc operator (Prevents race conditions)
async function adjustAccountBalance(accountName, delta, session = null) {
  const numDelta = Number(delta);
  if (!accountName || !numDelta) return null;
  const trimmed = accountName.trim();
  const filter = trimmed.match(/^[0-9a-fA-F]{24}$/)
    ? { _id: trimmed }
    : { name: { $regex: new RegExp(`^${escapeRegex(trimmed)}$`, 'i') } };

  const updatedAcc = await Account.findOneAndUpdate(
    filter,
    { $inc: { balance: numDelta } },
    { new: true, runValidators: true, session }
  );
  return updatedAcc;
}

// ISSUE 3: Safe backfill of memberId for existing DiningSettlement and DiningLedger
async function backfillMemberIds() {
  try {
    const allMembers = await DiningMember.find().lean();
    if (allMembers.length === 0) return;

    const memberMap = new Map();
    allMembers.forEach(m => {
      memberMap.set(`${m.group || 'work'}_${normalizeKey(m.name)}`, m._id);
    });

    // 1. DiningSettlement
    const unlinkedSettlements = await DiningSettlement.find({ memberId: { $in: [null, undefined] } });
    for (const s of unlinkedSettlements) {
      const key = `${s.category || 'work'}_${normalizeKey(s.personName)}`;
      const mId = memberMap.get(key);
      if (mId) {
        await DiningSettlement.updateOne({ _id: s._id }, { $set: { memberId: mId } });
      }
    }

    // 2. DiningLedger splits
    const unlinkedBills = await DiningLedger.find({ 'splits.memberId': { $in: [null, undefined] } });
    for (const b of unlinkedBills) {
      let modified = false;
      for (const sp of b.splits) {
        if (!sp.memberId) {
          const key = `${b.category || 'work'}_${normalizeKey(sp.personName)}`;
          const mId = memberMap.get(key);
          if (mId) {
            sp.memberId = mId;
            modified = true;
          }
        }
      }
      if (modified) {
        await DiningLedger.updateOne({ _id: b._id }, { $set: { splits: b.splits } });
      }
    }
  } catch (err) {
    console.error('Lỗi backfill memberIds:', err.message);
  }
}

// ==================== SEED DATA HELPER (PRESERVES EXISTING DATA) ====================
async function seedDefaultData(force = false) {
  try {
    // 1. Config
    const configCount = await Config.countDocuments();
    if (configCount === 0 || force) {
      if (force) await Config.deleteMany({});
      await Config.create({
        initialCash: 3741742,
        weeklyLimit: 1500000,
        currentWeek: 1,
        syncPin: 'CFO-8888'
      });
    }

    // 2. Accounts (Ngân hàng & Tiền mặt riêng)
    const accountsCount = await Account.countDocuments();
    if (accountsCount === 0 || force) {
      if (force) await Account.deleteMany({});
      await Account.create([
        { name: 'Vietcombank', type: 'bank', balance: 3280742, hubRole: 'hub1_income', accountNumber: '...VCB' },
        { name: 'MoMo', type: 'ewallet', balance: 61000, hubRole: 'hub2_dining', accountNumber: 'Ví MoMo' },
        { name: 'Tiền mặt', type: 'cash', balance: 400000, hubRole: 'hub4_personal', accountNumber: 'Ví tiền mặt' }
      ]);
    }

    // 3. Supplier Debts (Nợ từng nhà cung cấp riêng)
    const suppliersCount = await SupplierDebt.countDocuments();
    if (suppliersCount === 0 || force) {
      if (force) await SupplierDebt.deleteMany({});
      await SupplierDebt.create([
        { supplierKey: 'ncc pass thue', supplierName: 'NCC Pass Thuế', remainingAmount: 420000, notes: 'Vốn reset pass thuế' },
        { supplierKey: 'xuong khac dau', supplierName: 'Xưởng Khắc Dấu Tuấn Hương', remainingAmount: 190000, notes: 'Vốn khắc dấu Tuấn Hương' }
      ]);
    }

    // 4. Cashflow Reminders (Lịch nhắc dòng tiền)
    const remindersCount = await CashflowReminder.countDocuments();
    if (remindersCount === 0 || force) {
      if (force) await CashflowReminder.deleteMany({});
      await CashflowReminder.create([
        { date: '2026-11-05', title: 'Nhận lương công ty (+17.000.000đ)', amount: 17000000, type: 'income', hubRole: 'hub1_income', status: 'pending' },
        { date: '2026-11-05', title: 'Trích chi Quỹ Gia Đình (6 người)', amount: 2500000, type: 'expense', hubRole: 'hub3_family', status: 'pending' },
        { date: '2026-11-08', title: 'Thu nợ Yến mượn tiền quỹ (+300.000đ)', amount: 300000, type: 'income', hubRole: 'hub2_dining', status: 'pending' },
        { date: '2026-11-09', title: 'Nạp hạn mức tuần mới vào Ví cá nhân (1.500.000đ)', amount: 1500000, type: 'expense', hubRole: 'hub4_personal', status: 'pending' },
        { date: '2026-11-30', title: 'Thanh toán Hũ tiền hàng cho các NCC (610.000đ)', amount: 610000, type: 'expense', hubRole: 'hub1_income', status: 'pending' }
      ]);
    }

    // 5. Dining Members (14 người nhóm làm việc giữ nguyên + 6 người gia đình)
    const membersCount = await DiningMember.countDocuments();
    if (membersCount === 0 || force) {
      if (force) await DiningMember.deleteMany({});
      await DiningMember.insertMany([
        { personKey: 'yến', name: 'Yến', group: 'work', openingBalance: 1276411 },
        { personKey: 'thịnh', name: 'Thịnh', group: 'work', openingBalance: 20004 },
        { personKey: 'long', name: 'Long', group: 'work', openingBalance: -8004088 },
        { personKey: 'hải', name: 'Hải', group: 'work', openingBalance: -933475 },
        { personKey: 'tuyết ngân', name: 'Tuyết Ngân', group: 'work', openingBalance: -473517 },
        { personKey: 'như ý', name: 'Như Ý', group: 'work', openingBalance: 943499 },
        { personKey: 'dương', name: 'Dương', group: 'work', openingBalance: 301750 },
        { personKey: 'thu ngân', name: 'Thu Ngân', group: 'work', openingBalance: -34913 },
        { personKey: 'hoài', name: 'Hoài', group: 'work', openingBalance: -59597 },
        { personKey: 'ngọc tuyền', name: 'Ngọc Tuyền', group: 'work', openingBalance: 2790663 },
        { personKey: 'quỳnh', name: 'Quỳnh', group: 'work', openingBalance: 0 },
        { personKey: 'phụng', name: 'Phụng', group: 'work', openingBalance: 0 },
        { personKey: 'nguyên', name: 'Nguyên', group: 'work', openingBalance: 0 },
        { personKey: 'hp', name: 'HP', group: 'work', openingBalance: 368507 }
      ]);
    } else {
      await DiningMember.updateMany({ group: { $exists: false } }, { $set: { group: 'work' } });
    }

    // Seed 6 thành viên Quỹ Gia Đình nếu chưa có
    const familyMembersCount = await DiningMember.countDocuments({ group: 'family' });
    if (familyMembersCount === 0) {
      await DiningMember.insertMany([
        { personKey: 'yen', name: 'Yến', group: 'family', openingBalance: 0 },
        { personKey: 'thịnh', name: 'Thịnh', group: 'family', openingBalance: 0 },
        { personKey: 'long', name: 'Long', group: 'family', openingBalance: 0 },
        { personKey: 'hải', name: 'Hải', group: 'family', openingBalance: 0 },
        { personKey: 'thuy', name: 'Thuý (tôi)', group: 'family', openingBalance: 0, isOwner: true },
        { personKey: 'bao', name: 'Bảo (người yêu tôi)', group: 'family', openingBalance: 0 }
      ]);
    }

    // 6. Dining Settlements (4 giao dịch nạp / mượn giữ nguyên)
    const settlementsCount = await DiningSettlement.countDocuments();
    if (settlementsCount === 0 || force) {
      if (force) await DiningSettlement.deleteMany({});
      await DiningSettlement.insertMany([
        { monthKey: '2026-11', personKey: 'yến', personName: 'Yến', category: 'work', amount: 300000, direction: 'out', topupKind: 'borrow', accountName: 'Vietcombank', addToAccount: false, note: 'Yến mượn tiền quỹ', date: '2026-11-02' },
        { monthKey: '2026-11', personKey: 'quỳnh', personName: 'Quỳnh', category: 'work', amount: 16000, direction: 'in', topupKind: 'prepaid', accountName: 'MoMo', addToAccount: false, note: 'CK MoMo', date: '2026-11-02' },
        { monthKey: '2026-11', personKey: 'phụng', personName: 'Phụng', category: 'work', amount: 29000, direction: 'in', topupKind: 'prepaid', accountName: 'MoMo', addToAccount: false, note: 'CK MoMo', date: '2026-11-02' },
        { monthKey: '2026-11', personKey: 'nguyên', personName: 'Nguyên', category: 'work', amount: 16000, direction: 'in', topupKind: 'prepaid', accountName: 'MoMo', addToAccount: false, note: 'CK MoMo', date: '2026-11-02' }
      ]);
    }

    // 7. Dining Bills (2 bữa ăn giữ nguyên)
    const billsCount = await DiningLedger.countDocuments();
    if (billsCount === 0 || force) {
      if (force) await DiningLedger.deleteMany({});
      await DiningLedger.create([
        {
          date: '2026-11-02',
          monthKey: '2026-11',
          mealTitle: 'Cơm trưa (5 người: Tôi, Hoài, Hải, Yến, HP)',
          category: 'work',
          totalBill: 156000,
          myShare: 31200,
          splitMode: 'equal',
          paidAccount: 'Vietcombank',
          deductFromAccount: false,
          deductWeeklyLimit: true,
          splits: [
            { personKey: 'tôi', personName: 'Tôi', amount: 31200, paid: true, isMe: true },
            { personKey: 'yến', personName: 'Yến', amount: 31200, paid: false, isMe: false },
            { personKey: 'hải', personName: 'Hải', amount: 31200, paid: false, isMe: false },
            { personKey: 'hoài', personName: 'Hoài', amount: 31200, paid: false, isMe: false },
            { personKey: 'hp', personName: 'HP', amount: 31200, paid: false, isMe: false }
          ],
          notes: 'Chia đều 5 người'
        },
        {
          date: '2026-11-02',
          monthKey: '2026-11',
          mealTitle: 'Ăn tối (Tôi & Thịnh)',
          category: 'work',
          totalBill: 182000,
          myShare: 122000,
          splitMode: 'custom',
          paidAccount: 'Vietcombank',
          deductFromAccount: false,
          deductWeeklyLimit: true,
          splits: [
            { personKey: 'tôi', personName: 'Tôi', amount: 122000, paid: true, isMe: true },
            { personKey: 'thịnh', personName: 'Thịnh', amount: 60000, paid: false, isMe: false }
          ],
          notes: 'Thịnh 60k, Tôi 122k'
        }
      ]);
    }

    // 8. Transactions (Sổ giao dịch thu/chi ban đầu)
    const txCount = await Transaction.countDocuments();
    if (txCount === 0 || force) {
      if (force) await Transaction.deleteMany({});
      await Transaction.create([
        {
          date: '2026-11-02',
          title: 'Chi tiền cơm trưa văn phòng (5 người)',
          amount: 156000,
          type: 'expense',
          accountName: 'Vietcombank',
          category: 'Ăn uống nhóm',
          hubRole: 'hub2_dining',
          impactsWeeklyLimit: false,
          notes: 'Thanh toán quét mã QR Vietcombank'
        },
        {
          date: '2026-11-02',
          title: 'Ăn tối (Tôi & Thịnh)',
          amount: 182000,
          type: 'expense',
          accountName: 'Vietcombank',
          category: 'Ăn uống cá nhân',
          hubRole: 'hub4_personal',
          impactsWeeklyLimit: true,
          notes: 'Thịnh 60k, Tôi 122k (trừ hạn mức tuần)'
        },
        {
          date: '2026-11-02',
          title: 'Khách thanh toán cọc dịch vụ thuế',
          amount: 500000,
          type: 'income',
          accountName: 'Vietcombank',
          category: 'Kinh doanh',
          hubRole: 'hub1_income',
          impactsWeeklyLimit: false,
          notes: 'Thu dịch vụ cấp lại pass thuế'
        }
      ]);
    }

    // 9. Debts (Không tự động tạo nợ mẫu khi danh sách rỗng để tránh tái sinh nợ ảo)
    if (force) {
      await Debt.deleteMany({});
      await Debt.create([
        { personName: 'Chị Lan', amount: 500000, type: 'receivable', dueDate: '2026-11-05', note: 'Chị Lan vay tiền mặt', status: 'pending' },
        { personName: 'Bạn Tuấn', amount: 200000, type: 'payable', dueDate: '2026-11-07', note: 'Nợ tiền mua hộ đồ Shopee', status: 'pending' }
      ]);
    }

    // 10. Service Orders
    const ordersCount = await ServiceOrder.countDocuments();
    if (ordersCount === 0 || force) {
      if (force) await ServiceOrder.deleteMany({});
      await ServiceOrder.create([
        { customerName: 'Cty Nam An', serviceName: 'Reset Pass Thuế', costPrice: 300000, salePrice: 650000, supplierKey: 'ncc pass thue', supplierName: 'NCC Pass Thuế', customerPaid: true, supplierPaid: false, note: 'Khách chuyển VCB, chưa trả NCC' },
        { customerName: 'Bác Sĩ Cường', serviceName: 'Khắc Dấu Chức Danh', costPrice: 90000, salePrice: 220000, supplierKey: 'xuong khac dau', supplierName: 'Xưởng Khắc Dấu Tuấn Hương', customerPaid: true, supplierPaid: false, note: 'Đã thu tiền mặt' }
      ]);
    }

    // 11. Personal Expenses & Subscriptions (Hub 4 - Sức khỏe, Giải trí & Tiện ích cá nhân)
    const personalCount = await PersonalExpense.countDocuments();
    if (personalCount === 0 || force) {
      if (force) await PersonalExpense.deleteMany({});
      await PersonalExpense.insertMany([
        {
          title: 'Thẻ tập Gym & Fitness (2 người)',
          category: 'health_fitness',
          type: 'fixed_bill',
          amount: 600000,
          cycle: 'monthly',
          dueDay: 5,
          status: 'pending',
          paidAccount: 'Vietcombank',
          notes: 'Chi phí tập luyện sức khỏe cố định hàng tháng'
        },
        {
          title: 'Gói Netflix 4K Premium',
          category: 'streaming_tech',
          type: 'fixed_bill',
          amount: 260000,
          cycle: 'monthly',
          dueDay: 15,
          status: 'paid',
          paidDate: '2026-11-01',
          paidAccount: 'MoMo',
          notes: 'Dịch vụ xem phim giải trí cuối tuần của 2 người'
        },
        {
          title: 'YouTube Premium Family',
          category: 'streaming_tech',
          type: 'fixed_bill',
          amount: 89000,
          cycle: 'monthly',
          dueDay: 20,
          status: 'pending',
          paidAccount: 'Vietcombank',
          notes: 'Nghe nhạc & xem video không quảng cáo'
        },
        {
          title: 'Gói lưu trữ iCloud 2TB',
          category: 'living_utility',
          type: 'fixed_bill',
          amount: 59000,
          cycle: 'monthly',
          dueDay: 25,
          status: 'paid',
          paidDate: '2026-11-02',
          paidAccount: 'Vietcombank',
          notes: 'Lưu trữ hình ảnh, dữ liệu kỷ niệm 2 người'
        },
        {
          title: 'Trích Tiết Kiệm Tháng 11 (15% Hub 4)',
          category: 'savings',
          type: 'savings_deposit',
          amount: 900000,
          cycle: 'monthly',
          dueDay: 1,
          status: 'paid',
          paidDate: '2026-11-01',
          paidAccount: 'Vietcombank',
          notes: 'Quy tắc Hub 4: Tiết kiệm trước 10-15% khi nhận tiền từ Hub 1'
        }
      ]);
    }

    // 12. Users & RBAC (Khởi tạo tài khoản Quản trị viên mặc định nếu chưa có)
    const adminExists = await User.findOne({ username: 'admin' });
    if (!adminExists) {
      const defaultAdmin = new User({
        username: 'admin',
        fullName: 'Quản Trị Viên (Admin)',
        phone: '0900000000',
        role: 'admin',
        isAdmin: true,
        isActive: true,
        permissions: {
          viewOverview: true,
          manageAccounts: true,
          manageTransactions: true,
          manageDiningWork: true,
          manageDiningFamily: true,
          managePersonalHub: true,
          manageDebts: true,
          manageUsers: true,
          manageConfig: true
        }
      });
      defaultAdmin.setPassword('12345678');
      defaultAdmin.isDefaultPassword = true;
      await defaultAdmin.save();
      console.log('✓ Đã khởi tạo tài khoản quản trị mặc định: admin / 12345678');
    }

    console.log('✓ Dữ liệu mặc định đã sẵn sàng trong MongoDB Atlas');
  } catch (err) {
    console.error('Lỗi khi seedDefaultData:', err.message);
  }
}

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

function getMemberSortIndex(name, group = 'work') {
  if (!name) return 999;
  const norm = normalizeKey(name);
  if (group === 'family') {
    const idx = FAMILY_MEMBER_SORT_ORDER.findIndex(o => normalizeKey(o) === norm);
    return idx !== -1 ? idx : 999;
  }
  const idx = WORK_MEMBER_SORT_ORDER.findIndex(o => normalizeKey(o) === norm);
  return idx !== -1 ? idx : 999;
}

// Trả về danh sách các key định danh khả dĩ cho một thành viên/giao dịch để khớp chính xác không lệch dấu
function getMemberLookupKeys(group, personKey, name) {
  const keys = new Set();
  const g = group || 'work';
  if (personKey) {
    const pk = normalizeKey(personKey);
    if (pk) {
      keys.add(`${g}_${pk}`);
      keys.add(`${g}_${normalizeKey(personKey.replace(/\(.*?\)/g, ''))}`);
    }
  }
  if (name) {
    const nk = normalizeKey(name);
    if (nk) {
      keys.add(`${g}_${nk}`);
      keys.add(`${g}_${normalizeKey(name.replace(/\(.*?\)/g, ''))}`);
    }
  }
  return Array.from(keys).filter(k => !k.endsWith('_'));
}

// Nhận diện chính xác Chủ sổ (không được tính là khách nợ / người chuyển trước)
// Hỗ trợ cả cờ isOwner trong DB lẫn nhãn tên như "Thuý (tôi)", "Thúy (tôi)", "Tôi"
// Lưu ý: KHÔNG khớp nhầm với "Bảo (người yêu tôi)" nhờ kiểm tra chính xác nội dung trong ngoặc.
function isOwnerIdentity(name = '', personKey = '', isOwnerFlag = false) {
  if (isOwnerFlag) return true;
  const rawName = String(name || '').trim().toLowerCase();
  const normName = normalizeKey(rawName);
  const normKey = normalizeKey(personKey || '');
  if (normName === 'toi' || normKey === 'toi') return true;
  if (/\(\s*(tôi|toi|chủ sổ|chu so|me|owner)\s*\)/i.test(rawName)) return true;
  return false;
}

// Tính phần chi thực sự của Chủ sổ trong 1 hóa đơn (bao gồm myShare + các split cũ lỡ gắn tên Chủ sổ như "Thuý (tôi)")
function getBillOwnerShareBreakdown(bill, ownerMemberIdSet = null) {
  const baseMyShare = Number(bill?.myShare) || 0;
  let legacyOwnerSplitAmount = 0;
  let hasMeSplit = false;
  let hasLegacyOwnerSplit = false;

  (bill?.splits || []).forEach(sp => {
    const amt = Number(sp.amount) || 0;
    if (sp.isMe || normalizeKey(sp.personName) === 'toi') {
      if (amt > 0) hasMeSplit = true;
      return;
    }
    const idMatched = sp.memberId && ownerMemberIdSet && ownerMemberIdSet.has(sp.memberId.toString());
    if (idMatched || isOwnerIdentity(sp.personName, sp.personKey, false)) {
      legacyOwnerSplitAmount += amt;
      if (amt > 0) hasLegacyOwnerSplit = true;
    }
  });

  return {
    baseMyShare,
    legacyOwnerSplitAmount,
    effectiveMyShare: safeMath.add(baseMyShare, legacyOwnerSplitAmount),
    hasDuplicateOwnerSplit: (baseMyShare > 0 || hasMeSplit) && hasLegacyOwnerSplit
  };
}

// Kiểm tra giao dịch có phải cấn trừ nội bộ giữa 2 sổ (không phải nạp mới / cho mượn tiền thật)
function isInternalTransferSettlement(s) {
  if (!s) return false;
  return Boolean(s.transferRef) || s.topupKind === 'transfer_in' || s.topupKind === 'transfer_out';
}

// Tính 3 lớp tiền mặt chuẩn CFO: Két Đóng Băng | Hồ Vận Hành (Hub 1+2+3) | Ví Tiêu Cá Nhân (Hub 4)
function computeCashLayers(accounts = [], dueSupplierDebt = 0, diningPayable = 0, diningReceivable = 0, externalReceivableDebt = 0) {
  let lockedVaultCash = 0;
  let operatingCash = 0;
  let personalSpendCash = 0;
  const lockedVaultNames = [];

  (accounts || []).forEach(acc => {
    const bal = Number(acc.balance) || 0;
    if (acc.isLockedVault) {
      lockedVaultCash = safeMath.add(lockedVaultCash, bal);
      lockedVaultNames.push(acc.name);
    } else if (acc.hubRole === 'hub4_personal') {
      personalSpendCash = safeMath.add(personalSpendCash, bal);
    } else {
      operatingCash = safeMath.add(operatingCash, bal);
    }
  });

  const operatingObligations = safeMath.add(Number(dueSupplierDebt) || 0, Number(diningPayable) || 0);
  const operatingCushion = safeMath.subtract(operatingCash, operatingObligations);
  const totalOutsideReceivables = safeMath.add(Number(diningReceivable) || 0, Number(externalReceivableDebt) || 0);

  return {
    lockedVaultCash,
    lockedVaultCount: lockedVaultNames.length,
    lockedVaultNames,
    operatingCash,
    personalSpendCash,
    operatingObligations,
    operatingCushion,
    totalOutsideReceivables
  };
}

// ==================== HELPERS SỔ NỢ 2 CHIỀU (CÓ THỜI HẠN vs KHÔNG THỜI HẠN + TRẢ TỪNG PHẦN) ====================
function getDebtRemainingAmount(debt) {
  if (!debt || debt.status === 'paid') return 0;
  const total = Math.max(0, Number(debt.amount) || 0);
  const paid = Math.max(0, Number(debt.paidAmount) || 0);
  return Math.max(0, safeMath.subtract(total, paid));
}

function isDebtTimed(debt) {
  if (!debt) return false;
  if (debt.termType === 'open_ended') return false;
  return Boolean(debt.dueDate && String(debt.dueDate).trim());
}

// Chỉ đưa các khoản Nợ CÓ THỜI HẠN (termType = 'timed' & có dueDate) đang chờ thanh toán lên Timeline Dự Thu / Dự Chi
// Các khoản Nợ KHÔNG THỜI HẠN (open_ended) nằm yên trong Sổ Nợ để theo dõi, KHÔNG làm ảo/đỏ Timeline ngắn hạn!
function buildUpcomingTimedDebtItems(debts = []) {
  const results = [];
  for (const d of (debts || [])) {
    if (!d || d.status === 'paid') continue;
    if (!isDebtTimed(d)) continue;
    const remaining = getDebtRemainingAmount(d);
    if (remaining <= 0) continue;

    const isReceivable = d.type === 'receivable';
    const paidPart = Math.max(0, Number(d.paidAmount) || 0);
    const paidTag = paidPart > 0
      ? ` • Đã ${isReceivable ? 'thu' : 'trả'} ${Math.round(paidPart).toLocaleString('vi-VN')}đ/${Math.round(Number(d.amount) || 0).toLocaleString('vi-VN')}đ`
      : '';

    results.push({
      _id: 'personal_debt_' + d._id,
      personalDebtId: d._id,
      title: isReceivable
        ? `Thu nợ có hạn: ${d.personName}`
        : `Trả nợ có hạn: ${d.personName}`,
      amount: remaining,
      type: isReceivable ? 'income' : 'expense',
      hubRole: d.hubRole || 'hub4_personal',
      accountName: d.settledAccount || '',
      date: String(d.dueDate).trim(),
      notes: d.note
        ? `${d.note}${paidTag} • [Sổ Nợ Có Thời Hạn]`
        : `[Sổ Nợ 2 Chiều - Có Thời Hạn${paidTag}]`,
      source: 'personal_debt',
      isPersonalDebt: true,
      debtType: d.type,
      status: 'pending',
      createdAt: d.createdAt || new Date()
    });
  }
  return results;
}

// Helper calculation engine for Dining Groups (Work vs Family)
function calculateDiningGroup(bills, settlements, members) {
  const billPaidTotal = bills.reduce((sum, b) => sum + (b.totalBill || 0), 0);

  // Tách riêng dòng tiền Nạp / Mượn THẬT với Cấn trừ nội bộ 2 sổ (tránh hiện ảo 39tr Cho mượn tiền!)
  const totalTopups = settlements
    .filter(s => s.direction === 'in' && !isInternalTransferSettlement(s))
    .reduce((sum, s) => sum + (s.amount || 0), 0);
  const totalBorrowed = settlements
    .filter(s => s.direction === 'out' && !isInternalTransferSettlement(s))
    .reduce((sum, s) => sum + (s.amount || 0), 0);
  const totalTransferIn = settlements
    .filter(s => s.direction === 'in' && isInternalTransferSettlement(s))
    .reduce((sum, s) => sum + (s.amount || 0), 0);
  const totalTransferOut = settlements
    .filter(s => s.direction === 'out' && isInternalTransferSettlement(s))
    .reduce((sum, s) => sum + (s.amount || 0), 0);

  const memberObjList = [];
  const memberKeyMap = new Map();
  const ownerMemberByGroup = new Map();
  const ownerMemberIdSet = new Set();

  members.forEach(m => {
    const rawKey = normalizeKey(m.personKey || m.name);
    const isOwner = isOwnerIdentity(m.name, m.personKey, Boolean(m.isOwner));
    const group = m.group || 'work';
    const memberObj = {
      id: m._id,
      personKey: rawKey,
      name: m.name,
      group,
      isOwner,
      openingBalance: m.openingBalance || 0,
      isBadDebt: isOwner ? false : Boolean(m.isBadDebt), // Chủ sổ không bao giờ là nợ xấu
      phone: m.phone || '',
      note: m.note || '',
      topups: 0,
      borrowed: 0,
      realTopups: 0,
      realBorrowed: 0,
      transferIn: 0,
      transferOut: 0,
      eaten: 0,
      mealCount: 0,
      currentBalance: isOwner ? 0 : (m.openingBalance || 0)
    };
    memberObjList.push(memberObj);

    if (isOwner) {
      if (m._id) ownerMemberIdSet.add(m._id.toString());
      if (!ownerMemberByGroup.has(group)) {
        ownerMemberByGroup.set(group, memberObj);
      }
    }

    // Đăng ký cả ObjectId chuẩn
    if (m._id) {
      memberKeyMap.set(m._id.toString(), memberObj);
    }

    // Đăng ký tất cả các alias định danh
    getMemberLookupKeys(m.group, m.personKey, m.name).forEach(k => {
      memberKeyMap.set(k, memberObj);
    });
  });

  settlements.forEach(s => {
    let matchedMember = null;
    if (s.memberId && memberKeyMap.has(s.memberId.toString())) {
      matchedMember = memberKeyMap.get(s.memberId.toString());
    } else {
      const sKeys = getMemberLookupKeys(s.category, s.personKey, s.personName);
      for (const k of sKeys) {
        if (memberKeyMap.has(k)) {
          matchedMember = memberKeyMap.get(k);
          break;
        }
      }
    }
    if (matchedMember) {
      const amt = s.amount || 0;
      const isTransfer = isInternalTransferSettlement(s);
      if (s.direction === 'in') {
        matchedMember.topups += amt;
        if (isTransfer) matchedMember.transferIn += amt;
        else matchedMember.realTopups += amt;
        if (!matchedMember.isOwner) matchedMember.currentBalance += amt;
      } else if (s.direction === 'out') {
        matchedMember.borrowed += amt;
        if (isTransfer) matchedMember.transferOut += amt;
        else matchedMember.realBorrowed += amt;
        if (!matchedMember.isOwner) matchedMember.currentBalance -= amt;
      }
    }
  });

  let myShareTotal = 0;
  let colleaguesEatenTotal = 0;

  const enrichedBills = bills.map(b => {
    const billGroup = b.category || 'work';
    const baseMyShare = Number(b.myShare) || 0;
    let legacyOwnerSplitAmount = 0;
    let hasMeSplit = false;
    let hasLegacyOwnerSplit = false;

    (b.splits || []).forEach(sp => {
      const spAmt = Number(sp.amount) || 0;
      if (sp.isMe || normalizeKey(sp.personName) === 'toi') {
        if (spAmt > 0) hasMeSplit = true;
        return;
      }

      let matchedMember = null;
      if (sp.memberId && memberKeyMap.has(sp.memberId.toString())) {
        matchedMember = memberKeyMap.get(sp.memberId.toString());
      } else {
        const spKeys = getMemberLookupKeys(billGroup, sp.personKey, sp.personName);
        for (const k of spKeys) {
          if (memberKeyMap.has(k)) {
            matchedMember = memberKeyMap.get(k);
            break;
          }
        }
      }

      const spIsOwner = (matchedMember && matchedMember.isOwner) || isOwnerIdentity(sp.personName, sp.personKey, false);
      if (spIsOwner) {
        // Phần chi lỡ gắn vào thành viên Chủ sổ (VD: "Thuý (tôi)") -> hợp nhất vào Phần Chi Chủ Sổ, KHÔNG tạo nợ ảo
        legacyOwnerSplitAmount += spAmt;
        if (spAmt > 0) hasLegacyOwnerSplit = true;
        return;
      }

      colleaguesEatenTotal += spAmt;
      if (matchedMember) {
        matchedMember.eaten += spAmt;
        matchedMember.mealCount += 1;
        matchedMember.currentBalance -= spAmt;
      }
    });

    const effectiveMyShare = safeMath.add(baseMyShare, legacyOwnerSplitAmount);
    myShareTotal = safeMath.add(myShareTotal, effectiveMyShare);

    // Nếu nhóm này có dòng đại diện Chủ sổ (như "Thuý (tôi)" ở Quỹ Gia Đình), phản ánh tổng phần chi thực tế của Chủ sổ (đã tự trả từ TK, công nợ = 0đ)
    const groupOwner = ownerMemberByGroup.get(billGroup);
    if (groupOwner && effectiveMyShare > 0) {
      groupOwner.eaten = safeMath.add(groupOwner.eaten, effectiveMyShare);
      groupOwner.mealCount += 1;
    }

    // QUAN TRỌNG: Chuyển Mongoose Document sang plain object bằng toObject() trước khi spread
    // (nếu spread trực tiếp Mongoose Document sẽ mất _id, mealTitle, splits... làm mất hiển thị danh sách hóa đơn!)
    const plainBill = (b && typeof b.toObject === 'function') ? b.toObject() : b;
    return {
      ...plainBill,
      effectiveMyShare,
      hasDuplicateOwnerSplit: (baseMyShare > 0 || hasMeSplit) && hasLegacyOwnerSplit
    };
  });

  const membersList = memberObjList.sort((a, b) => {
    const oA = getMemberSortIndex(a.name, a.group);
    const oB = getMemberSortIndex(b.name, b.group);
    if (oA !== oB) return oA - oB;
    return a.name.localeCompare(b.name, 'vi');
  });

  // CHUẨN KẾ TOÁN: Loại trừ tuyệt đối Chủ sổ (isOwner) khỏi Công nợ Phải thu (Nợ tôi) và Phải trả (Dư quỹ)
  // Đồng thời chỉ đếm surplusCount với người có số dư dương > 0 (tránh đếm người đã hòa 0đ là "chuyển trước")
  const nonOwnerMembers = membersList.filter(m => !m.isOwner);
  const surplusMembers = nonOwnerMembers.filter(m => m.currentBalance > 0);
  const debtMembers = nonOwnerMembers.filter(m => m.currentBalance < 0);
  const totalSurplusFund = surplusMembers.reduce((sum, m) => sum + m.currentBalance, 0);
  const totalDebtReceivable = Math.abs(debtMembers.reduce((sum, m) => sum + m.currentBalance, 0));

  // Phân loại nợ dài hạn / khó đòi vs Nợ thu hồi được (cho Hub 2 & Hub 3)
  const badDebtMembers = debtMembers.filter(m => m.isBadDebt);
  const collectibleDebtMembers = debtMembers.filter(m => !m.isBadDebt);
  const totalBadDebtReceivable = Math.abs(badDebtMembers.reduce((sum, m) => sum + m.currentBalance, 0));
  const totalCollectibleDebtReceivable = Math.abs(collectibleDebtMembers.reduce((sum, m) => sum + m.currentBalance, 0));

  return {
    billPaidTotal,
    billCount: enrichedBills.length,
    totalTopups,
    topupCount: settlements.length,
    totalBorrowed,
    totalTransferIn,
    totalTransferOut,
    colleaguesEatenTotal,
    myShareTotal,
    totalSurplusFund,
    surplusCount: surplusMembers.length,
    totalDebtReceivable,
    debtCount: debtMembers.length,
    totalBadDebtReceivable,
    badDebtCount: badDebtMembers.length,
    totalCollectibleDebtReceivable,
    collectibleDebtCount: collectibleDebtMembers.length,
    members: membersList,
    bills: enrichedBills,
    settlements
  };
}

// Hợp nhất sổ công nợ cho tab "Tất Cả" & Sức khỏe tài chính tổng thể:
// Mỗi người xuất hiện ở cả 2 sổ (Yến, Thịnh, Long, Hải, Bảo) được gộp thành 1 dòng duy nhất với Số Dư Ròng 2 sổ,
// tự động triệt tiêu các giao dịch cấn trừ nội bộ giữa 2 sổ (không cần bấm Cấn trừ tay nhiều lần).
function buildUnifiedCombinedDiningStats(workStats, familyStats, allSettlements = []) {
  const unifiedMap = new Map();

  const getBasePersonKey = (name, personKey) => {
    const cleanName = String(name || '').replace(/\(.*?\)/g, '').trim();
    const nk = normalizeKey(cleanName || name || personKey || '');
    return nk || normalizeKey(personKey || name || '');
  };

  const mergeMember = (m) => {
    const key = m.isOwner ? '__owner__' : getBasePersonKey(m.name, m.personKey);
    if (!unifiedMap.has(key)) {
      unifiedMap.set(key, {
        id: m.id,
        workMemberId: m.group !== 'family' ? m.id : null,
        familyMemberId: m.group === 'family' ? m.id : null,
        personKey: m.personKey,
        name: m.name,
        group: m.group,
        isDual: false,
        isOwner: Boolean(m.isOwner),
        openingBalance: m.openingBalance || 0,
        isBadDebt: Boolean(!m.isOwner && m.isBadDebt),
        phone: m.phone || '',
        note: m.note || '',
        topups: m.realTopups || 0,
        borrowed: m.realBorrowed || 0,
        realTopups: m.realTopups || 0,
        realBorrowed: m.realBorrowed || 0,
        transferIn: m.transferIn || 0,
        transferOut: m.transferOut || 0,
        eaten: m.eaten || 0,
        mealCount: m.mealCount || 0,
        workBalance: m.group !== 'family' ? (m.isOwner ? 0 : (m.currentBalance || 0)) : 0,
        familyBalance: m.group === 'family' ? (m.isOwner ? 0 : (m.currentBalance || 0)) : 0,
        currentBalance: m.isOwner ? 0 : (m.currentBalance || 0)
      });
    } else {
      const existing = unifiedMap.get(key);
      if (m.group !== 'family') {
        existing.workMemberId = m.id;
        existing.workBalance = safeMath.add(existing.workBalance, m.isOwner ? 0 : (m.currentBalance || 0));
      } else {
        existing.familyMemberId = m.id;
        existing.familyBalance = safeMath.add(existing.familyBalance, m.isOwner ? 0 : (m.currentBalance || 0));
      }
      if (existing.group !== m.group) {
        existing.group = 'both';
        existing.isDual = true;
      }
      // Ưu tiên tên ngắn gọn không có chú thích dài thừa nếu người đó có tên chuẩn bên Quỹ Ăn Nhóm (VD: "Bảo" thay vì "Bảo (người yêu tôi)")
      if (!existing.isOwner && m.name && existing.name && m.name.length < existing.name.length) {
        existing.name = m.name;
      }
      existing.isOwner = existing.isOwner || Boolean(m.isOwner);
      existing.isBadDebt = !existing.isOwner && (existing.isBadDebt || Boolean(m.isBadDebt));
      existing.openingBalance = safeMath.add(existing.openingBalance, m.openingBalance || 0);
      existing.realTopups = safeMath.add(existing.realTopups, m.realTopups || 0);
      existing.realBorrowed = safeMath.add(existing.realBorrowed, m.realBorrowed || 0);
      existing.topups = existing.realTopups;
      existing.borrowed = existing.realBorrowed;
      existing.transferIn = safeMath.add(existing.transferIn, m.transferIn || 0);
      existing.transferOut = safeMath.add(existing.transferOut, m.transferOut || 0);
      existing.eaten = safeMath.add(existing.eaten, m.eaten || 0);
      existing.mealCount += (m.mealCount || 0);
      existing.currentBalance = existing.isOwner ? 0 : safeMath.add(existing.workBalance, existing.familyBalance);
    }
  };

  (workStats.members || []).forEach(mergeMember);
  (familyStats.members || []).forEach(mergeMember);

  // Cộng thêm phần chi Chủ sổ của Quỹ Ăn Nhóm vào dòng Chủ sổ hợp nhất (nếu có) để khớp 100% với myShareTotal
  const combinedMyShareTotal = safeMath.add(workStats.myShareTotal || 0, familyStats.myShareTotal || 0);
  if (unifiedMap.has('__owner__')) {
    const ownerRow = unifiedMap.get('__owner__');
    ownerRow.eaten = combinedMyShareTotal;
  }

  const membersList = Array.from(unifiedMap.values()).sort((a, b) => {
    const oA = Math.min(getMemberSortIndex(a.name, 'work'), getMemberSortIndex(a.name, 'family'));
    const oB = Math.min(getMemberSortIndex(b.name, 'work'), getMemberSortIndex(b.name, 'family'));
    if (oA !== oB) return oA - oB;
    return a.name.localeCompare(b.name, 'vi');
  });

  const nonOwnerMembers = membersList.filter(m => !m.isOwner);
  const surplusMembers = nonOwnerMembers.filter(m => m.currentBalance > 0);
  const debtMembers = nonOwnerMembers.filter(m => m.currentBalance < 0);
  const totalSurplusFund = surplusMembers.reduce((sum, m) => sum + m.currentBalance, 0);
  const totalDebtReceivable = Math.abs(debtMembers.reduce((sum, m) => sum + m.currentBalance, 0));

  const badDebtMembers = debtMembers.filter(m => m.isBadDebt);
  const collectibleDebtMembers = debtMembers.filter(m => !m.isBadDebt);
  const totalBadDebtReceivable = Math.abs(badDebtMembers.reduce((sum, m) => sum + m.currentBalance, 0));
  const totalCollectibleDebtReceivable = Math.abs(collectibleDebtMembers.reduce((sum, m) => sum + m.currentBalance, 0));

  // Hợp nhất bills đã được chuyển sang plain object (toObject) từ workStats & familyStats và sắp xếp mới nhất trước
  const mergedBills = [...(workStats.bills || []), ...(familyStats.bills || [])].sort((a, b) => {
    const dCmp = String(b.date || '').localeCompare(String(a.date || ''));
    if (dCmp !== 0) return dCmp;
    return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
  });

  return {
    billPaidTotal: safeMath.add(workStats.billPaidTotal || 0, familyStats.billPaidTotal || 0),
    billCount: mergedBills.length,
    totalTopups: safeMath.add(workStats.totalTopups || 0, familyStats.totalTopups || 0),
    topupCount: allSettlements.length,
    totalBorrowed: safeMath.add(workStats.totalBorrowed || 0, familyStats.totalBorrowed || 0),
    totalTransferIn: safeMath.add(workStats.totalTransferIn || 0, familyStats.totalTransferIn || 0),
    totalTransferOut: safeMath.add(workStats.totalTransferOut || 0, familyStats.totalTransferOut || 0),
    colleaguesEatenTotal: safeMath.add(workStats.colleaguesEatenTotal || 0, familyStats.colleaguesEatenTotal || 0),
    myShareTotal: combinedMyShareTotal,
    totalSurplusFund,
    surplusCount: surplusMembers.length,
    totalDebtReceivable,
    debtCount: debtMembers.length,
    totalBadDebtReceivable,
    badDebtCount: badDebtMembers.length,
    totalCollectibleDebtReceivable,
    collectibleDebtCount: collectibleDebtMembers.length,
    isUnifiedView: true,
    members: membersList,
    bills: mergedBills,
    settlements: allSettlements
  };
}

// ==================== HEALTH CHECK ENDPOINT ====================
app.get('/api/health', (req, res) => {
  const readyState = mongoose.connection.readyState;
  const states = { 0: 'disconnected', 1: 'connected', 2: 'connecting', 3: 'disconnecting' };
  res.json({
    status: readyState === 1 ? 'ok' : 'degraded',
    mongodb: {
      status: states[readyState] || 'unknown',
      readyState,
      hasEnvUri: Boolean(process.env.MONGODB_URI),
      maskedUri: process.env.MONGODB_URI ? process.env.MONGODB_URI.replace(/:\/\/[^:]+:[^@]+@/, '://***:***@') : null,
      lastError: lastMongoError ? lastMongoError.message : null
    }
  });
});

// ==================== AUTH & RBAC MIDDLEWARES ====================
async function authenticateToken(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ success: false, error: 'Vui lòng đăng nhập để tiếp tục' });
    }
    const token = authHeader.split(' ')[1];
    if (!token) {
      return res.status(401).json({ success: false, error: 'Thiếu mã xác thực (Token)' });
    }
    const user = await User.findOne({
      $or: [
        { sessionToken: token },
        { sessionTokens: token }
      ],
      isActive: true
    });
    if (!user || (user.tokenExpiresAt && user.tokenExpiresAt < new Date())) {
      return res.status(401).json({ success: false, error: 'Phiên đăng nhập đã hết hạn hoặc tài khoản bị tạm khóa' });
    }
    req.user = user;
    req.authToken = token;
    next();
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Lỗi xác thực: ' + err.message });
  }
}

function requirePermission(permKey) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ success: false, error: 'Chưa đăng nhập' });
    }
    if (req.user.isAdmin) {
      return next(); // Admin luôn có toàn quyền tuyệt đối
    }
    if (req.user.permissions && req.user.permissions[permKey]) {
      return next();
    }
    return res.status(403).json({
      success: false,
      error: `Tài khoản của bạn chưa được cấp quyền [${permKey}]. Hãy liên hệ Quản trị viên (Admin) để cấu hình quyền trên giao diện.`
    });
  };
}

function requireAnyPermission(...permKeys) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ success: false, error: 'Chưa đăng nhập' });
    if (req.user.isAdmin) return next();
    if (req.user.permissions && permKeys.some(k => req.user.permissions[k])) {
      return next();
    }
    return res.status(403).json({
      success: false,
      error: `Tài khoản của bạn chưa được cấp quyền [${permKeys.join(' hoặc ')}]. Hãy liên hệ Quản trị viên (Admin) để cấu hình.`
    });
  };
}

// ==================== AUTHENTICATION APIS ====================
app.post('/api/auth/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ success: false, error: 'Vui lòng nhập tên đăng nhập và mật khẩu' });
    }
    const cleanUsername = username.toLowerCase().trim();
    const user = await User.findOne({ username: cleanUsername });
    if (!user) {
      return res.status(401).json({ success: false, error: 'Tên đăng nhập hoặc mật khẩu không chính xác' });
    }
    if (!user.isActive) {
      return res.status(403).json({ success: false, error: 'Tài khoản của bạn đã bị tạm khóa. Vui lòng liên hệ Admin.' });
    }

    let isValid = user.validPassword(password);
    // Hỗ trợ mật khẩu mặc định 12345678 và mật khẩu ban đầu
    if (!isValid && (password === '12345678' || password === 'Admin@123456')) {
      if (user.validPassword('12345678') || user.validPassword('Admin@123456')) {
        isValid = true;
      }
    }

    if (!isValid) {
      return res.status(401).json({ success: false, error: 'Tên đăng nhập hoặc mật khẩu không chính xác' });
    }

    // Kiểm tra xem user có đang dùng mật khẩu mặc định không
    const isDefault = Boolean(user.isDefaultPassword || user.validPassword('12345678') || user.validPassword('Admin@123456'));

    const token = user.generateToken();
    await user.save();

    res.json({
      success: true,
      token,
      user: {
        id: user._id,
        username: user.username,
        fullName: user.fullName,
        phone: user.phone,
        role: user.role,
        isAdmin: user.isAdmin,
        isActive: user.isActive,
        isDefaultPassword: isDefault,
        permissions: user.permissions
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/auth/me', authenticateToken, async (req, res) => {
  const isDefault = Boolean(req.user.isDefaultPassword || req.user.validPassword('12345678') || req.user.validPassword('Admin@123456'));
  res.json({
    success: true,
    user: {
      id: req.user._id,
      username: req.user.username,
      fullName: req.user.fullName,
      phone: req.user.phone,
      role: req.user.role,
      isAdmin: req.user.isAdmin,
      isActive: req.user.isActive,
      isDefaultPassword: isDefault,
      permissions: req.user.permissions
    }
  });
});

// API Đổi Mật Khẩu (Cập nhật thẳng vào Database MongoDB)
app.post('/api/auth/change-password', authenticateToken, async (req, res) => {
  try {
    const { oldPassword, newPassword } = req.body;
    if (!newPassword || newPassword.trim().length < 6) {
      return res.status(400).json({ success: false, error: 'Mật khẩu mới phải có tối thiểu 6 ký tự' });
    }

    const user = await User.findById(req.user._id);
    if (!user) {
      return res.status(404).json({ success: false, error: 'Không tìm thấy tài khoản người dùng' });
    }

    // Nếu người dùng nhập mật khẩu cũ thì kiểm tra tính đúng đắn
    if (oldPassword && oldPassword.trim().length > 0) {
      const matchOld = user.validPassword(oldPassword.trim()) || 
                       (user.username === 'admin' && (oldPassword.trim() === '12345678' || oldPassword.trim() === 'Admin@123456'));
      if (!matchOld) {
        return res.status(400).json({ success: false, error: 'Mật khẩu hiện tại không chính xác' });
      }
    }

    user.setPassword(newPassword.trim());
    user.isDefaultPassword = false;
    await user.save();

    res.json({
      success: true,
      message: 'Đổi mật khẩu thành công! Mật khẩu mới đã được cập nhật vào database MongoDB Atlas.',
      user: {
        id: user._id,
        username: user.username,
        fullName: user.fullName,
        phone: user.phone,
        role: user.role,
        isAdmin: user.isAdmin,
        isActive: user.isActive,
        isDefaultPassword: false,
        permissions: user.permissions
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/auth/logout', authenticateToken, async (req, res) => {
  try {
    const token = req.authToken;
    if (Array.isArray(req.user.sessionTokens)) {
      req.user.sessionTokens = req.user.sessionTokens.filter(t => t && t !== token);
    }
    if (req.user.sessionToken === token) {
      req.user.sessionToken = req.user.sessionTokens?.length
        ? req.user.sessionTokens[req.user.sessionTokens.length - 1]
        : null;
    }
    if (!req.user.sessionToken && (!req.user.sessionTokens || req.user.sessionTokens.length === 0)) {
      req.user.tokenExpiresAt = null;
    }
    await req.user.save();
    res.json({ success: true, message: 'Đăng xuất thành công' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== ADMIN USER & PERMISSION MANAGEMENT (RBAC) APIS ====================
// Lấy danh sách tất cả người dùng và cấu hình phân quyền của họ
app.get('/api/admin/users', authenticateToken, requirePermission('manageUsers'), async (req, res) => {
  try {
    const users = await User.find({}, '-passwordHash -passwordSalt').sort({ isAdmin: -1, createdAt: 1 });
    res.json({ success: true, users });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Tạo người dùng mới và gán quyền trực tiếp
app.post('/api/admin/users', authenticateToken, requirePermission('manageUsers'), async (req, res) => {
  try {
    const { username, password, fullName, phone, role, isActive, permissions } = req.body;
    if (!username || !fullName) {
      return res.status(400).json({ success: false, error: 'Vui lòng nhập Tên đăng nhập và Họ tên' });
    }
    const cleanUsername = username.toLowerCase().trim();
    const existing = await User.findOne({ username: cleanUsername });
    if (existing) {
      return res.status(400).json({ success: false, error: `Tên đăng nhập "${cleanUsername}" đã tồn tại trên hệ thống` });
    }

    const isUserAdmin = role === 'admin';
    const newUser = new User({
      username: cleanUsername,
      fullName: fullName.trim(),
      phone: phone ? phone.trim() : '',
      role: role || 'custom',
      isAdmin: isUserAdmin,
      isActive: isActive !== false,
      permissions: permissions || {
        viewOverview: true,
        manageAccounts: false,
        manageTransactions: false,
        manageDiningWork: true,
        manageDiningFamily: false,
        managePersonalHub: false,
        manageDebts: false,
        manageUsers: false,
        manageConfig: false
      }
    });

    if (isUserAdmin) {
      Object.keys(newUser.permissions).forEach(k => {
        newUser.permissions[k] = true;
      });
    }

    // Mật khẩu mặc định khi tạo mới là 12345678 nếu không nhập
    const initialPassword = (password && password.trim().length > 0) ? password.trim() : '12345678';
    newUser.setPassword(initialPassword);
    newUser.isDefaultPassword = (initialPassword === '12345678');
    await newUser.save();

    res.json({
      success: true,
      message: `Đã tạo người dùng "${newUser.fullName}" thành công!`,
      user: {
        id: newUser._id,
        username: newUser.username,
        fullName: newUser.fullName,
        phone: newUser.phone,
        role: newUser.role,
        isAdmin: newUser.isAdmin,
        isActive: newUser.isActive,
        permissions: newUser.permissions
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Cập nhật người dùng & lưu thay đổi phân quyền thời gian thực vào MongoDB
app.put('/api/admin/users/:id', authenticateToken, requirePermission('manageUsers'), async (req, res) => {
  try {
    const { fullName, phone, role, isActive, permissions, password } = req.body;
    const targetUser = await User.findById(req.params.id);
    if (!targetUser) {
      return res.status(404).json({ success: false, error: 'Không tìm thấy người dùng' });
    }

    // Bảo vệ an toàn: không cho tự khóa tài khoản admin đang đăng nhập
    if (String(targetUser._id) === String(req.user._id)) {
      if (isActive === false) {
        return res.status(400).json({ success: false, error: 'Bạn không thể tự khóa tài khoản của chính mình!' });
      }
    }

    if (fullName) targetUser.fullName = fullName.trim();
    if (phone !== undefined) targetUser.phone = phone.trim();
    if (role !== undefined) targetUser.role = role;
    if (isActive !== undefined) targetUser.isActive = Boolean(isActive);

    if (role === 'admin') {
      targetUser.isAdmin = true;
    } else if (targetUser.username !== 'admin') {
      targetUser.isAdmin = false;
    }

    // Cập nhật từng quyền chi tiết (Granular Permissions)
    if (permissions && typeof permissions === 'object') {
      targetUser.permissions = {
        ...targetUser.permissions.toObject(),
        ...permissions
      };
      if (targetUser.isAdmin) {
        Object.keys(targetUser.permissions).forEach(k => {
          targetUser.permissions[k] = true;
        });
      }
    }

    // Nếu có truyền mật khẩu mới -> cập nhật
    if (password && password.trim().length > 0) {
      targetUser.setPassword(password.trim());
      targetUser.isDefaultPassword = (password.trim() === '12345678');
    }

    await targetUser.save();

    res.json({
      success: true,
      message: `Cập nhật phân quyền cho "${targetUser.fullName}" thành công!`,
      user: {
        id: targetUser._id,
        username: targetUser.username,
        fullName: targetUser.fullName,
        phone: targetUser.phone,
        role: targetUser.role,
        isAdmin: targetUser.isAdmin,
        isActive: targetUser.isActive,
        permissions: targetUser.permissions
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Xóa người dùng
app.delete('/api/admin/users/:id', authenticateToken, requirePermission('manageUsers'), async (req, res) => {
  try {
    const targetUser = await User.findById(req.params.id);
    if (!targetUser) {
      return res.status(404).json({ success: false, error: 'Không tìm thấy người dùng' });
    }
    if (String(targetUser._id) === String(req.user._id)) {
      return res.status(400).json({ success: false, error: 'Bạn không thể xóa tài khoản bạn đang đăng nhập' });
    }
    if (targetUser.username === 'admin') {
      return res.status(400).json({ success: false, error: 'Không thể xóa tài khoản Quản trị hệ thống gốc (admin)' });
    }

    await User.findByIdAndDelete(req.params.id);
    res.json({ success: true, message: `Đã xóa người dùng "${targetUser.fullName}"` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== DASHBOARD FULL REAL-TIME API ====================
app.get('/api/dashboard', authenticateToken, async (req, res) => {
  try {
    let config = await Config.findOne();
    if (!config) {
      config = await Config.create({ initialCash: 3741742, weeklyLimit: 1500000, currentWeek: 1 });
    }

    const [
      accounts,
      supplierDebts,
      reminders,
      serviceOrders,
      customers,
      diningBills,
      diningMembers,
      diningSettlements,
      debts,
      transactions,
      incomes,
      personalExpenses
    ] = await Promise.all([
      Account.find().sort({ type: 1, name: 1 }),
      SupplierDebt.find().sort({ remainingAmount: -1, createdAt: -1 }),
      CashflowReminder.find().sort({ date: 1, createdAt: 1 }),
      ServiceOrder.find().sort({ date: -1, createdAt: -1, _id: -1 }),
      Customer.find().sort({ customerName: 1 }),
      DiningLedger.find().sort({ date: -1, createdAt: -1, _id: -1 }),
      DiningMember.find().sort({ name: 1 }),
      DiningSettlement.find().sort({ date: -1, createdAt: -1, _id: -1 }),
      Debt.find().sort({ dueDate: 1 }),
      Transaction.find().sort({ date: -1, createdAt: -1, _id: -1 }),
      Income.find().sort({ date: 1 }),
      PersonalExpense.find().sort({ dueDay: 1, createdAt: 1 })
    ]);

    // --- 1. SỐ DƯ THỰC TẾ TỪNG NGÂN HÀNG & TIỀN MẶT RIÊNG ---
    const totalPhysicalCash = accounts.reduce((sum, a) => sum + (a.balance || 0), 0);

    // Phân bổ 4 Tài Khoản Cốt Lõi (4 Hubs Framework)
    const hubs = {
      hub1_income: { title: 'Hub 1: Thu Nhập & Kinh Doanh', balance: 0, accounts: [] },
      hub2_dining: { title: 'Hub 2: Quỹ Ứng Tiền Ăn Nhóm', balance: 0, accounts: [] },
      hub3_family: { title: 'Hub 3: Quỹ Gia Đình (6 người)', balance: 0, accounts: [] },
      hub4_personal: { title: 'Hub 4: Chi Tiêu Cá Nhân & Tiết Kiệm', balance: 0, accounts: [] }
    };

    accounts.forEach(acc => {
      const role = acc.hubRole && hubs[acc.hubRole] ? acc.hubRole : 'hub1_income';
      hubs[role].balance += (acc.balance || 0);
      hubs[role].accounts.push(acc);
    });

    // --- 2. HŨ TIỀN HÀNG NỢ TỪNG NHÀ CUNG CẤP (SUPPLIER DEBTS) ---
    const totalSupplierDebt = supplierDebts.reduce((sum, s) => sum + (s.remainingAmount || 0), 0);

    // --- 3. TIỀN THỰC SỰ KHẢ DỤNG ---
    const spendableCash = totalPhysicalCash - totalSupplierDebt;

    // --- 4. HẠN MỨC TIÊU TUẦN ---
    const { startStr: currentWeekStartStr, endStr: currentWeekEndStr } = getVietnamWeekRange();

    // Tập hợp ID của các bản ghi đại diện Chủ sổ để tính đúng phần chi Chủ sổ (kể cả hóa đơn cũ)
    const ownerMemberIdSet = new Set(
      diningMembers
        .filter(m => isOwnerIdentity(m.name, m.personKey, Boolean(m.isOwner)))
        .map(m => String(m._id))
    );

    // Phần ăn cá nhân của tôi trong tuần này có deductWeeklyLimit !== false
    const myDiningShareWeekly = diningBills
      .filter(b => b.deductWeeklyLimit !== false && b.date >= currentWeekStartStr && b.date <= currentWeekEndStr)
      .reduce((sum, b) => safeMath.add(sum, getBillOwnerShareBreakdown(b, ownerMemberIdSet).effectiveMyShare), 0);

    // Tính toán chi tiêu cá nhân Hub 4 và hoàn tiền theo múi giờ Việt Nam (Asia/Ho_Chi_Minh) qua MongoDB aggregation
    const speedometerData = await calculateWeeklySpeedometerAgg();
    const transactionsWeeklySpent = speedometerData.grossWeeklySpent;
    const hub4WeeklyRefunds = speedometerData.hub4WeeklyRefunds;

    const weeklyPaidDebts = debts
      .filter(d => d.type === 'payable' && d.status === 'paid' && d.paidDate >= currentWeekStartStr && d.paidDate <= currentWeekEndStr)
      .reduce((sum, d) => sum + (d.amount || 0), 0);

    const grossWeeklySpent = safeMath.add(safeMath.add(myDiningShareWeekly, transactionsWeeklySpent), weeklyPaidDebts);
    const currentWeekSpent = Math.max(0, safeMath.subtract(grossWeeklySpent, hub4WeeklyRefunds));
    const weeklyPercent = config.weeklyLimit > 0 ? Math.round((currentWeekSpent / config.weeklyLimit) * 100) : 0;

    // --- 5. SỔ ĂN NHÓM & QUỸ GIA ĐÌNH ---
    const workBills = diningBills.filter(b => b.category !== 'family');
    const familyBills = diningBills.filter(b => b.category === 'family');

    const workSettlements = diningSettlements.filter(s => s.category !== 'family');
    const familySettlements = diningSettlements.filter(s => s.category === 'family');

    const workMembers = diningMembers.filter(m => m.group !== 'family');
    const familyMembers = diningMembers.filter(m => m.group === 'family');

    const workStats = calculateDiningGroup(workBills, workSettlements, workMembers);
    const familyStats = calculateDiningGroup(familyBills, familySettlements, familyMembers);
    const combinedStats = buildUnifiedCombinedDiningStats(workStats, familyStats, diningSettlements);

    // --- 6. SỔ NỢ 2 CHIỀU TỔNG HỢP (CÓ THỜI HẠN vs KHÔNG THỜI HẠN) ---
    const pendingDebts = debts.filter(d => d.status === 'pending' && getDebtRemainingAmount(d) > 0);
    const timedPendingDebts = pendingDebts.filter(d => isDebtTimed(d));
    const openPendingDebts = pendingDebts.filter(d => !isDebtTimed(d));

    const sumRem = (arr, t) => arr.filter(d => d.type === t).reduce((s, d) => safeMath.add(s, getDebtRemainingAmount(d)), 0);
    const timedReceivableDebt = sumRem(timedPendingDebts, 'receivable');
    const timedPayableDebt = sumRem(timedPendingDebts, 'payable');
    const openReceivableDebt = sumRem(openPendingDebts, 'receivable');
    const openPayableDebt = sumRem(openPendingDebts, 'payable');
    const totalReceivableDebt = safeMath.add(timedReceivableDebt, openReceivableDebt);
    const totalPayableDebt = safeMath.add(timedPayableDebt, openPayableDebt);

    // --- 7. HUB 4: SỔ CHI TIÊU CÁ NHÂN & TIẾT KIỆM (QUY TRÌNH THÁC NƯỚC 3 BƯỚC) ---
    // Sử dụng safeMath để triệt tiêu sai số dấu phẩy động (IEEE 754 precision)
    const hub4Budget = config.hub4MonthlyBudget || 6000000;
    const savingsRate = config.savingsRate || 15;
    const targetSavings = safeMath.percent(hub4Budget, savingsRate);

    // 1. Tiết kiệm đã trích thực tế
    const savingsList = personalExpenses.filter(e => e.type === 'savings_deposit' || e.category === 'savings');
    const actualSavings = safeMath.sum(savingsList.map(e => e.amount));

    // 2. Hóa đơn cá nhân cố định (Gym, Streaming, Tiện ích sống)
    const fixedBillsList = personalExpenses.filter(e => e.type === 'fixed_bill');
    const totalFixedBills = safeMath.sum(fixedBillsList.map(e => e.amount));
    const paidFixedBills = safeMath.sum(fixedBillsList.filter(e => e.status === 'paid').map(e => e.amount));
    const pendingFixedBills = safeMath.sum(fixedBillsList.filter(e => e.status === 'pending').map(e => e.amount));

    // 3. Hạn mức tiêu xài khả dụng thực tế của 2 người (Ăn ngoài, Cà phê, Mua sắm)
    // = Tổng Ngân Sách - Tiết Kiệm - Hóa Đơn Cố Định (Tính toán chính xác từng xu với safeMath)
    const spendableFlexibleMonthly = Math.max(0, safeMath.subtract(safeMath.subtract(hub4Budget, targetSavings), totalFixedBills));
    const personalSpentMonthly = safeMath.add(myDiningShareWeekly, transactionsWeeklySpent);

    const card4_personal_hub = {
      monthlyBudget: hub4Budget,
      savingsRate,
      targetSavings,
      actualSavings,
      savingsList,
      totalFixedBills,
      paidFixedBills,
      pendingFixedBills,
      fixedBillsList,
      spendableFlexibleMonthly,
      currentMonthFlexibleSpent: personalSpentMonthly,
      remainingFlexibleMonthly: Math.max(0, spendableFlexibleMonthly - personalSpentMonthly),
      weeklyLimit: config.weeklyLimit,
      weeklySpent: currentWeekSpent,
      weeklyRemaining: Math.max(0, config.weeklyLimit - currentWeekSpent),
      weeklyPercent,
      allExpenses: personalExpenses
    };

    // --- 8. TỔNG HỢP GIAO DỊCH TOÀN HỆ THỐNG (UNIFIED TRANSACTIONS) ---
    const unifiedTransactions = await getUnifiedTransactions({ limit: 150 });

    res.json({
      success: true,
      config,
      accounts: {
        totalCash: totalPhysicalCash,
        list: accounts,
        hubs
      },
      supplierPot: {
        totalAmount: totalSupplierDebt,
        suppliers: supplierDebts
      },
      card1_cash: {
        totalCash: totalPhysicalCash,
        spendableCash,
        supplierPot: totalSupplierDebt,
        cashLayers: computeCashLayers(
          accounts,
          totalSupplierDebt,
          combinedStats.totalSurplusFund || 0,
          combinedStats.totalDebtReceivable || 0,
          totalReceivableDebt
        )
      },
      card2_weekly: {
        limit: config.weeklyLimit,
        spent: currentWeekSpent,
        grossSpent: grossWeeklySpent,
        hub4Refunds: hub4WeeklyRefunds,
        percent: weeklyPercent,
        isWarning: weeklyPercent >= 80,
        isBrake: weeklyPercent >= 100,
        breakdown: {
          diningShare: myDiningShareWeekly,
          transactions: transactionsWeeklySpent,
          paidDebts: weeklyPaidDebts,
          refundsCredit: hub4WeeklyRefunds
        }
      },
      card4_dining: {
        ...workStats, // default fallback to workStats
        work: workStats,
        family: familyStats,
        combined: combinedStats,
        allMembers: diningMembers
      },
      card4_personal_hub,
      transactions: unifiedTransactions,
      reminders,
      allDebts: debts,
      debtSummary: {
        totalReceivable: totalReceivableDebt,
        totalPayable: totalPayableDebt,
        timedReceivable: timedReceivableDebt,
        timedPayable: timedPayableDebt,
        openReceivable: openReceivableDebt,
        openPayable: openPayableDebt,
        timedCount: timedPendingDebts.length,
        openCount: openPendingDebts.length
      },
      allOrders: serviceOrders,
      allCustomers: buildCustomerDebtDirectory(customers, serviceOrders),
      projectionHealth: await calculateProjectionHealth('all'),
      currentUser: {
        id: req.user._id,
        username: req.user.username,
        fullName: req.user.fullName,
        role: req.user.role,
        isAdmin: req.user.isAdmin,
        permissions: req.user.permissions
      }
    });
  } catch (err) {
    console.error('Lỗi API dashboard:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ISSUE 3: Database-level Unified Feed using MongoDB $unionWith aggregation pipeline (prevents OOM)
async function getUnifiedTransactions(filter = {}) {
  const page = parseInt(filter.page, 10) || 1;
  const limit = parseInt(filter.limit, 10) || 150;
  const result = await getUnifiedFeed(page, limit, filter);
  return result.transactions;
}

// ==================== 0. SỔ GIAO DỊCH THU / CHI / CHUYỂN KHOẢN (CRUD) ====================
app.get('/api/transactions', authenticateToken, async (req, res) => {
  try {
    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 150;
    const result = await getUnifiedFeed(page, limit, req.query);
    res.json({
      success: true,
      transactions: result.transactions,
      pagination: result.pagination
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/transactions', authenticateToken, requirePermission('manageTransactions'), validateTransaction, async (req, res) => {
  try {
    const {
      date,
      title,
      amount,
      type,
      accountName,
      toAccountName,
      category,
      hubRole,
      impactsWeeklyLimit,
      notes
    } = req.body;

    const numAmount = Number(amount);
    const resolvedHubRole = hubRole || 'hub4_personal';

    // BUG 3 (Financial Isolation): Cờ Thấu chi NCC (usingSupplierFloat) CHỈ ĐƯỢC PHÉP kích hoạt nếu thuộc Hub 1 (Kinh doanh)
    // Hub 4 (Cá nhân), Hub 2 (Quỹ ăn), Hub 3 (Gia đình) tách biệt hoàn toàn
    let usingSupplierFloat = false;
    if (type === 'expense' && resolvedHubRole === 'hub1_income') {
      usingSupplierFloat = await isUsingSupplierFloat(numAmount, resolvedHubRole);
    }

    // BUG 4: impactsWeeklyLimit chỉ áp dụng cho Hub 4 (Cá nhân)
    const safeImpactsWeeklyLimit = (resolvedHubRole === 'hub4_personal')
      ? (impactsWeeklyLimit !== undefined ? Boolean(impactsWeeklyLimit) : (type === 'expense'))
      : false;

    const tx = await Transaction.create({
      date: date || new Date().toISOString().slice(0, 10),
      title: title.trim(),
      amount: numAmount,
      type: type || 'expense',
      accountName: accountName || 'Vietcombank',
      toAccountName: toAccountName || '',
      category: category || 'Chi tiêu',
      hubRole: resolvedHubRole,
      impactsWeeklyLimit: safeImpactsWeeklyLimit,
      usingSupplierFloat,
      notes: notes || ''
    });

    // ISSUE 4: Cập nhật số dư ngân hàng thời gian thực bằng toán tử $inc nguyên tử
    if (tx.type === 'expense') {
      await adjustAccountBalance(tx.accountName, -tx.amount);
    } else if (tx.type === 'income') {
      await adjustAccountBalance(tx.accountName, tx.amount);
    } else if (tx.type === 'transfer') {
      await adjustAccountBalance(tx.accountName, -tx.amount);
      if (tx.toAccountName) {
        await adjustAccountBalance(tx.toAccountName, tx.amount);
      }
    }

    res.json({ success: true, transaction: tx });
  } catch (err) {
    res.status(err.statusCode || 400).json({ success: false, message: err.message });
  }
});

app.put('/api/transactions/:id', authenticateToken, requirePermission('manageTransactions'), validateTransaction, async (req, res) => {
  try {
    const oldTx = await Transaction.findById(req.params.id);
    if (!oldTx) return res.status(404).json({ success: false, message: 'Không tìm thấy giao dịch' });

    const {
      date,
      title,
      amount,
      type,
      accountName,
      toAccountName,
      category,
      hubRole,
      impactsWeeklyLimit,
      notes
    } = req.body;

    const numAmount = Number(amount);

    // Hoàn tác số dư cũ nguyên tử bằng $inc
    if (oldTx.type === 'expense') {
      await adjustAccountBalance(oldTx.accountName, oldTx.amount);
    } else if (oldTx.type === 'income') {
      await adjustAccountBalance(oldTx.accountName, -oldTx.amount);
    } else if (oldTx.type === 'transfer') {
      await adjustAccountBalance(oldTx.accountName, oldTx.amount);
      if (oldTx.toAccountName) {
        await adjustAccountBalance(oldTx.toAccountName, -oldTx.amount);
      }
    }

    // BUG 3 (Financial Isolation): Thấu chi nội bộ khi cập nhật giao dịch
    const resolvedHubRole = hubRole || oldTx.hubRole || 'hub4_personal';
    let usingSupplierFloat = false;
    if (type === 'expense' && resolvedHubRole === 'hub1_income') {
      usingSupplierFloat = await isUsingSupplierFloat(numAmount, resolvedHubRole);
    }

    // BUG 4: impactsWeeklyLimit chỉ áp dụng cho Hub 4 (Cá nhân)
    const safeImpactsWeeklyLimit = (resolvedHubRole === 'hub4_personal')
      ? (impactsWeeklyLimit !== undefined ? Boolean(impactsWeeklyLimit) : (type === 'expense'))
      : false;

    oldTx.date = date || oldTx.date;
    oldTx.title = title.trim();
    oldTx.amount = numAmount;
    oldTx.type = type;
    oldTx.accountName = accountName;
    oldTx.toAccountName = toAccountName || '';
    oldTx.category = category;
    oldTx.hubRole = resolvedHubRole;
    oldTx.impactsWeeklyLimit = safeImpactsWeeklyLimit;
    oldTx.usingSupplierFloat = usingSupplierFloat;
    oldTx.notes = notes || '';

    await oldTx.save();

    // Áp dụng số dư mới nguyên tử bằng $inc
    if (oldTx.type === 'expense') {
      await adjustAccountBalance(oldTx.accountName, -oldTx.amount);
    } else if (oldTx.type === 'income') {
      await adjustAccountBalance(oldTx.accountName, oldTx.amount);
    } else if (oldTx.type === 'transfer') {
      await adjustAccountBalance(oldTx.accountName, -oldTx.amount);
      if (oldTx.toAccountName) {
        await adjustAccountBalance(oldTx.toAccountName, oldTx.amount);
      }
    }

    res.json({ success: true, transaction: oldTx });
  } catch (err) {
    res.status(err.statusCode || 400).json({ success: false, message: err.message });
  }
});

app.delete('/api/transactions/:id', authenticateToken, requirePermission('manageTransactions'), async (req, res) => {
  try {
    const tx = await Transaction.findById(req.params.id);
    if (!tx) return res.status(404).json({ success: false, message: 'Không tìm thấy giao dịch' });

    // Hoàn tác số dư
    if (tx.type === 'expense') {
      await adjustAccountBalance(tx.accountName, tx.amount);
    } else if (tx.type === 'income') {
      await adjustAccountBalance(tx.accountName, -tx.amount);
    } else if (tx.type === 'transfer') {
      await adjustAccountBalance(tx.accountName, tx.amount);
      if (tx.toAccountName) {
        await adjustAccountBalance(tx.toAccountName, -tx.amount);
      }
    }

    await tx.deleteOne();
    res.json({ success: true, message: 'Đã xóa giao dịch và hoàn tất cập nhật số dư' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ==================== 1. TÀI KHOẢN NGÂN HÀNG & TIỀN MẶT (CRUD) ====================
app.get('/api/accounts', authenticateToken, async (req, res) => {
  try {
    const accounts = await Account.find().sort({ type: 1, name: 1 });
    res.json({ success: true, accounts });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/accounts', authenticateToken, requirePermission('manageAccounts'), async (req, res) => {
  try {
    const { name, type, balance, accountNumber, hubRole, isLockedVault, note } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, message: 'Vui lòng nhập tên tài khoản / ngân hàng' });
    }
    const acc = await Account.create({
      name: name.trim(),
      type: type || 'bank',
      balance: Number(balance) || 0,
      accountNumber: accountNumber || '',
      hubRole: hubRole || 'hub1_income',
      isLockedVault: Boolean(isLockedVault),
      note: note || ''
    });
    res.json({ success: true, account: acc });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.put('/api/accounts/:id', authenticateToken, requirePermission('manageAccounts'), async (req, res) => {
  try {
    const { name, type, balance, accountNumber, hubRole, isLockedVault, note } = req.body;
    const updateData = {};
    if (name) updateData.name = name.trim();
    if (type) updateData.type = type;
    if (balance !== undefined) updateData.balance = Number(balance);
    if (accountNumber !== undefined) updateData.accountNumber = accountNumber;
    if (hubRole) updateData.hubRole = hubRole;
    if (isLockedVault !== undefined) updateData.isLockedVault = Boolean(isLockedVault);
    if (note !== undefined) updateData.note = note;

    const acc = await Account.findByIdAndUpdate(req.params.id, updateData, { new: true });
    if (!acc) return res.status(404).json({ success: false, message: 'Không tìm thấy tài khoản' });
    res.json({ success: true, account: acc });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.delete('/api/accounts/:id', authenticateToken, requirePermission('manageAccounts'), async (req, res) => {
  try {
    const acc = await Account.findByIdAndDelete(req.params.id);
    if (!acc) return res.status(404).json({ success: false, message: 'Không tìm thấy tài khoản' });
    res.json({ success: true, message: 'Đã xóa tài khoản' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ==================== 2. HŨ TIỀN HÀNG NỢ TỪNG NCC (CRUD) ====================
app.get('/api/supplier-debts', authenticateToken, async (req, res) => {
  try {
    const list = await SupplierDebt.find().sort({ remainingAmount: -1, createdAt: -1 });
    res.json({ success: true, suppliers: list });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/supplier-debts', authenticateToken, requirePermission('manageDebts'), validateSupplierDebt, async (req, res) => {
  try {
    const { supplierName, remainingAmount, totalAmount, paidAmount, phone, bankInfo, notes, dueDate } = req.body;
    if (!supplierName || !supplierName.trim()) {
      return res.status(400).json({ success: false, message: 'Vui lòng nhập tên nhà cung cấp' });
    }
    const sName = supplierName.trim();
    const sKey = normalizeKey(sName);
    const addAmt = Number(remainingAmount) || 0;
    const parsedDueDate = dueDate ? new Date(dueDate) : null;

    let sup = await SupplierDebt.findOne({
      $or: [
        { supplierKey: sKey },
        { supplierName: { $regex: new RegExp(`^${escapeRegex(sName)}$`, 'i') } }
      ]
    });

    if (sup) {
      sup.remainingAmount = (sup.remainingAmount || 0) + addAmt;
      if (totalAmount !== undefined) sup.totalAmount = (sup.totalAmount || 0) + (Number(totalAmount) || addAmt);
      if (paidAmount !== undefined) sup.paidAmount = (sup.paidAmount || 0) + (Number(paidAmount) || 0);
      if (phone !== undefined) sup.phone = phone;
      if (bankInfo !== undefined) sup.bankInfo = bankInfo;
      if (notes !== undefined) sup.notes = notes;
      if (dueDate !== undefined) sup.dueDate = parsedDueDate;
      sup.supplierKey = sKey;
      await sup.save();
    } else {
      sup = await SupplierDebt.create({
        supplierName: sName,
        supplierKey: sKey,
        totalAmount: totalAmount !== undefined ? Number(totalAmount) : addAmt,
        paidAmount: paidAmount !== undefined ? Number(paidAmount) : 0,
        remainingAmount: addAmt,
        dueDate: parsedDueDate,
        phone: phone || '',
        bankInfo: bankInfo || '',
        notes: notes || ''
      });
    }
    res.json({ success: true, supplier: sup });
  } catch (err) {
    // Tự động xử lý nếu gặp lỗi E11000 do index id_1 rác cũ trên MongoDB Atlas
    if (err.code === 11000 && err.message.includes('id_1')) {
      try {
        console.log('Phát hiện lỗi E11000 do index id_1 trên supplierdebts, tiến hành dropIndex...');
        await mongoose.connection.db.collection('supplierdebts').dropIndex('id_1');
        return res.status(400).json({ success: false, error: 'Đã dọn dẹp index, vui lòng thử lại' });
      } catch (retryErr) {
        return res.status(400).json({ success: false, error: retryErr.message });
      }
    }
    res.status(400).json({ success: false, error: err.message });
  }
});

app.put('/api/supplier-debts/:id', authenticateToken, requirePermission('manageDebts'), validateSupplierDebt, async (req, res) => {
  try {
    const { supplierName, remainingAmount, totalAmount, paidAmount, phone, bankInfo, notes, dueDate } = req.body;
    const sup = await SupplierDebt.findById(req.params.id);
    if (!sup) return res.status(404).json({ success: false, message: 'Không tìm thấy NCC' });

    if (supplierName) {
      sup.supplierName = supplierName.trim();
      sup.supplierKey = normalizeKey(supplierName);
    }
    if (totalAmount !== undefined) sup.totalAmount = Math.max(0, Number(totalAmount));
    if (paidAmount !== undefined) sup.paidAmount = Math.max(0, Number(paidAmount));
    if (remainingAmount !== undefined) {
      sup.remainingAmount = Math.max(0, Number(remainingAmount));
      if (totalAmount === undefined) {
        sup.totalAmount = sup.remainingAmount + (sup.paidAmount || 0);
      }
    }
    if (phone !== undefined) sup.phone = phone;
    if (bankInfo !== undefined) sup.bankInfo = bankInfo;
    if (notes !== undefined) sup.notes = notes;
    if (dueDate !== undefined) sup.dueDate = dueDate ? new Date(dueDate) : null;

    await sup.save();
    res.json({ success: true, supplier: sup });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.post('/api/supplier-debts/:id/pay', authenticateToken, requirePermission('manageDebts'), async (req, res) => {
  try {
    const { amount, accountName, deductFromAccount = true, date, note } = req.body;
    const payAmt = Number(amount);
    const sup = await SupplierDebt.findById(req.params.id);
    if (!sup) return res.status(404).json({ success: false, message: 'Không tìm thấy NCC' });

    const actualPaid = (!payAmt || payAmt >= sup.remainingAmount) ? sup.remainingAmount : Math.max(0, payAmt);
    if (actualPaid <= 0) {
      return res.status(400).json({ success: false, message: 'Số tiền trả nợ phải lớn hơn 0đ' });
    }

    const payDate = date || new Date().toISOString().slice(0, 10);
    const cleanAcc = (accountName || '').trim();
    const shouldDeduct = deductFromAccount !== false && Boolean(cleanAcc);

    if (!payAmt || payAmt >= sup.remainingAmount) {
      sup.remainingAmount = 0;
    } else {
      sup.remainingAmount = Math.max(0, sup.remainingAmount - payAmt);
    }
    sup.paidAmount = (sup.paidAmount || 0) + actualPaid;

    let createdTx = null;
    if (shouldDeduct && actualPaid > 0) {
      const updatedAcc = await adjustAccountBalance(cleanAcc, -actualPaid);
      const accHubRole = updatedAcc?.hubRole || 'hub1_income';
      createdTx = await Transaction.create({
        date: payDate,
        title: `Thanh toán nợ NCC: ${sup.supplierName}`,
        amount: actualPaid,
        type: 'expense',
        accountName: cleanAcc,
        category: 'Trả vốn NCC',
        hubRole: accHubRole,
        impactsWeeklyLimit: false,
        notes: note ? `${note} • [Đồng bộ Hũ Nợ NCC]` : '[Đồng bộ Hũ Nợ NCC]'
      });
    }

    const appliedToOrders = sup.remainingAmount === 0;
    if (appliedToOrders) {
      await ServiceOrder.updateMany(
        { supplierKey: sup.supplierKey, supplierPaid: { $ne: true } },
        {
          $set: {
            supplierPaid: true,
            supplierPaymentStatus: 'completed',
            supplierRemainingAmount: 0,
            supplierPaidDate: payDate,
            ...(cleanAcc ? { supplierPaidAccount: cleanAcc } : {})
          }
        }
      );
      if (Array.isArray(sup.paymentHistory)) {
        sup.paymentHistory.forEach(p => { p.appliedToOrders = true; });
      }
    }

    if (!Array.isArray(sup.paymentHistory)) sup.paymentHistory = [];
    sup.paymentHistory.push({
      amount: actualPaid,
      date: payDate,
      accountName: shouldDeduct ? cleanAcc : '',
      deductFromAccount: shouldDeduct,
      appliedToOrders,
      note: note || '',
      transactionId: createdTx ? createdTx._id : null
    });

    await sup.save();

    res.json({ success: true, supplier: sup, transaction: createdTx, message: 'Đã thanh toán cho NCC' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Cập nhật tài khoản ngân hàng / đồng bộ Sổ Giao Dịch cho 1 lần trả nợ NCC trong lịch sử
app.put('/api/supplier-debts/:id/payments/:paymentId', authenticateToken, requirePermission('manageDebts'), async (req, res) => {
  try {
    const { accountName, deductFromAccount = true, date, note } = req.body;
    const sup = await SupplierDebt.findById(req.params.id);
    if (!sup) return res.status(404).json({ success: false, message: 'Không tìm thấy NCC' });

    const payment = (sup.paymentHistory || []).id(req.params.paymentId);
    if (!payment) return res.status(404).json({ success: false, message: 'Không tìm thấy bản ghi trả nợ' });

    // Nếu trước đó đã trừ tiền tài khoản cũ, hoàn tác trước
    if (payment.deductFromAccount && payment.accountName) {
      await adjustAccountBalance(payment.accountName, payment.amount);
    }
    if (payment.transactionId) {
      await Transaction.findByIdAndDelete(payment.transactionId);
      payment.transactionId = null;
    }

    const cleanAcc = (accountName || '').trim();
    const shouldDeduct = deductFromAccount !== false && Boolean(cleanAcc);
    if (date) payment.date = date;
    if (note !== undefined) payment.note = note;

    let createdTx = null;
    if (shouldDeduct && payment.amount > 0) {
      const updatedAcc = await adjustAccountBalance(cleanAcc, -payment.amount);
      const accHubRole = updatedAcc?.hubRole || 'hub1_income';
      createdTx = await Transaction.create({
        date: payment.date || new Date().toISOString().slice(0, 10),
        title: `Thanh toán nợ NCC: ${sup.supplierName}`,
        amount: payment.amount,
        type: 'expense',
        accountName: cleanAcc,
        category: 'Trả vốn NCC',
        hubRole: accHubRole,
        impactsWeeklyLimit: false,
        notes: payment.note ? `${payment.note} • [Đồng bộ Hũ Nợ NCC]` : '[Đồng bộ Hũ Nợ NCC]'
      });
      payment.accountName = cleanAcc;
      payment.deductFromAccount = true;
      payment.transactionId = createdTx._id;
      if (payment.note && payment.note.includes('bấm "Chọn Ngân Hàng"')) {
        payment.note = '';
      }
    } else {
      payment.accountName = '';
      payment.deductFromAccount = false;
    }

    await sup.save();
    res.json({ success: true, supplier: sup, transaction: createdTx, message: 'Đã cập nhật nguồn tiền trả nợ NCC' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Xóa / Hoàn tác 1 lần trả nợ NCC trong lịch sử
app.delete('/api/supplier-debts/:id/payments/:paymentId', authenticateToken, requirePermission('manageDebts'), async (req, res) => {
  try {
    const sup = await SupplierDebt.findById(req.params.id);
    if (!sup) return res.status(404).json({ success: false, message: 'Không tìm thấy NCC' });

    const payment = (sup.paymentHistory || []).id(req.params.paymentId);
    if (!payment) return res.status(404).json({ success: false, message: 'Không tìm thấy bản ghi trả nợ' });

    const payAmt = Number(payment.amount) || 0;

    if (payment.deductFromAccount && payment.accountName && payAmt > 0) {
      await adjustAccountBalance(payment.accountName, payAmt);
    }
    if (payment.transactionId) {
      await Transaction.findByIdAndDelete(payment.transactionId);
    }

    sup.paidAmount = Math.max(0, (sup.paidAmount || 0) - payAmt);
    sup.remainingAmount = Math.max(0, (sup.remainingAmount || 0) + payAmt);
    sup.paymentHistory.pull({ _id: payment._id });

    await sup.save();
    res.json({ success: true, supplier: sup, message: 'Đã hoàn tác khoản trả nợ NCC' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.post('/api/supplier-debts/batch-pay-all', authenticateToken, requirePermission('manageDebts'), async (req, res) => {
  try {
    const { accountName, deductFromAccount = true, date, note } = req.body || {};
    const payDate = date || new Date().toISOString().slice(0, 10);
    const cleanAcc = (accountName || '').trim();
    const shouldDeduct = deductFromAccount !== false && Boolean(cleanAcc);

    const activeSuppliers = await SupplierDebt.find({ remainingAmount: { $gt: 0 } });
    for (const sup of activeSuppliers) {
      const payAmt = sup.remainingAmount || 0;
      if (payAmt <= 0) continue;

      let createdTx = null;
      if (shouldDeduct) {
        const updatedAcc = await adjustAccountBalance(cleanAcc, -payAmt);
        const accHubRole = updatedAcc?.hubRole || 'hub1_income';
        createdTx = await Transaction.create({
          date: payDate,
          title: `Thanh toán nợ NCC: ${sup.supplierName}`,
          amount: payAmt,
          type: 'expense',
          accountName: cleanAcc,
          category: 'Trả vốn NCC',
          hubRole: accHubRole,
          impactsWeeklyLimit: false,
          notes: note ? `${note} • [Tất toán gom toàn bộ NCC]` : '[Tất toán gom toàn bộ NCC]'
        });
      }

      sup.paidAmount = (sup.paidAmount || 0) + payAmt;
      sup.remainingAmount = 0;
      sup.status = 'completed';
      if (!Array.isArray(sup.paymentHistory)) sup.paymentHistory = [];
      sup.paymentHistory.forEach(p => { p.appliedToOrders = true; });
      sup.paymentHistory.push({
        amount: payAmt,
        date: payDate,
        accountName: shouldDeduct ? cleanAcc : '',
        deductFromAccount: shouldDeduct,
        appliedToOrders: true,
        note: note || 'Tất toán gom toàn bộ NCC',
        transactionId: createdTx ? createdTx._id : null
      });
      await sup.save();
    }

    await ServiceOrder.updateMany(
      { supplierPaid: { $ne: true } },
      {
        $set: {
          supplierPaid: true,
          supplierPaymentStatus: 'completed',
          supplierRemainingAmount: 0,
          supplierPaidDate: payDate,
          ...(cleanAcc ? { supplierPaidAccount: cleanAcc } : {})
        }
      }
    );
    res.json({ success: true, message: 'Đã thanh toán toàn bộ công nợ cho các nhà cung cấp (Reset hũ về 0đ)' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/supplier-debts/:id', authenticateToken, requirePermission('manageDebts'), async (req, res) => {
  try {
    const sup = await SupplierDebt.findByIdAndDelete(req.params.id);
    if (!sup) return res.status(404).json({ success: false, message: 'Không tìm thấy NCC' });
    res.json({ success: true, message: 'Đã xóa NCC' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ==================== 3. LỊCH NHẮC DÒNG TIỀN (CRUD) ====================
app.get('/api/reminders', authenticateToken, async (req, res) => {
  try {
    const reminders = await CashflowReminder.find().sort({ date: 1, createdAt: 1 });
    res.json({ success: true, reminders });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/reminders', authenticateToken, requirePermission('manageTransactions'), async (req, res) => {
  try {
    const { date, title, amount, type, hubRole, notes } = req.body;
    if (!title || !title.trim()) {
      return res.status(400).json({ success: false, message: 'Vui lòng nhập tiêu đề nhắc nhở' });
    }
    const rem = await CashflowReminder.create({
      date: date || new Date().toISOString().slice(0, 10),
      title: title.trim(),
      amount: Number(amount) || 0,
      type: type || 'expense',
      hubRole: hubRole || 'hub1_income',
      notes: notes || ''
    });
    res.json({ success: true, reminder: rem });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.put('/api/reminders/:id', authenticateToken, requirePermission('manageTransactions'), async (req, res) => {
  try {
    const { date, title, amount, type, hubRole, status, notes } = req.body;
    const updateData = {};
    if (date) updateData.date = date;
    if (title) updateData.title = title.trim();
    if (amount !== undefined) updateData.amount = Number(amount);
    if (type) updateData.type = type;
    if (hubRole) updateData.hubRole = hubRole;
    if (status) updateData.status = status;
    if (notes !== undefined) updateData.notes = notes;

    const rem = await CashflowReminder.findByIdAndUpdate(req.params.id, updateData, { new: true });
    if (!rem) return res.status(404).json({ success: false, message: 'Không tìm thấy dòng nhắc' });
    res.json({ success: true, reminder: rem });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.patch('/api/reminders/:id/toggle-status', authenticateToken, requirePermission('manageTransactions'), async (req, res) => {
  try {
    const rem = await CashflowReminder.findById(req.params.id);
    if (!rem) return res.status(404).json({ success: false, message: 'Không tìm thấy dòng nhắc' });
    rem.status = rem.status === 'completed' ? 'pending' : 'completed';
    await rem.save();
    res.json({ success: true, reminder: rem });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.delete('/api/reminders/:id', authenticateToken, requirePermission('manageTransactions'), async (req, res) => {
  try {
    const rem = await CashflowReminder.findByIdAndDelete(req.params.id);
    if (!rem) return res.status(404).json({ success: false, message: 'Không tìm thấy dòng nhắc' });
    res.json({ success: true, message: 'Đã xóa dòng nhắc dòng tiền' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ==================== TỔNG HỢP & DỰ BÁO SỨC KHỎE TÀI CHÍNH (UNIFIED PROJECTION HEALTH ENGINE) ====================
// BUG 1 & BUG 2: Đồng bộ hóa 100% giữa phương trình dự báo (operands) và số tổng (totalHealth)
// Không để Frontend tự tính nhẩm làm lệch số. Hỗ trợ các bộ lọc thời gian: 'all', '7days', '30days'.
async function calculateProjectionHealth(range = 'all', customStart = null, customEnd = null) {
  const [
    accounts,
    supplierDebts,
    diningBills,
    diningMembers,
    diningSettlements,
    upcomingTransactions,
    fixedPersonalBills,
    pendingPersonalDebts
  ] = await Promise.all([
    Account.find().lean(),
    SupplierDebt.find().lean(),
    DiningLedger.find().lean(),
    DiningMember.find().lean(),
    DiningSettlement.find().lean(),
    UpcomingTransaction.find().sort({ date: 1, createdAt: 1 }).lean(),
    PersonalExpense.find({ type: 'fixed_bill' }).lean(),
    Debt.find({ status: 'pending' }).lean()
  ]);

  // 1. Tiền mặt thực tế (Tổng số dư tất cả tài khoản ngân hàng & tiền mặt)
  const totalPhysicalCash = accounts.reduce((sum, a) => sum + (Number(a.balance) || 0), 0);

  // Phân bổ số dư cho 4 Hubs (Tài khoản Két Đóng Băng tách riêng khỏi số dư vận hành 4 Hubs để không báo ảo)
  const hubs = {
    hub1_income: { title: 'Hub 1: Thu Nhập & Kinh Doanh', balance: 0 },
    hub2_dining: { title: 'Hub 2: Quỹ Ứng Tiền Ăn Nhóm', balance: 0 },
    hub3_family: { title: 'Hub 3: Quỹ Gia Đình (6 người)', balance: 0 },
    hub4_personal: { title: 'Hub 4: Chi Tiêu Cá Nhân & Tiết Kiệm', balance: 0 }
  };
  accounts.forEach(acc => {
    if (acc.isLockedVault) return; // Két đóng băng không tính vào tiền xoay vòng các Hub
    const role = acc.hubRole && hubs[acc.hubRole] ? acc.hubRole : 'hub1_income';
    hubs[role].balance += (Number(acc.balance) || 0);
  });

  // 2. Hũ tiền hàng nợ Nhà Cung Cấp
  const totalAllSupplierDebt = supplierDebts.reduce((sum, s) => sum + (Number(s.remainingAmount) || 0), 0);

  // 3. Sổ quỹ ăn nhóm & gia đình (Hợp nhất theo người để tự động bù trừ 2 sổ)
  const workBills = diningBills.filter(b => b.category !== 'family');
  const familyBills = diningBills.filter(b => b.category === 'family');
  const workSettlements = diningSettlements.filter(s => s.category !== 'family');
  const familySettlements = diningSettlements.filter(s => s.category === 'family');
  const workMembers = diningMembers.filter(m => m.group !== 'family');
  const familyMembers = diningMembers.filter(m => m.group === 'family');
  const workStats = calculateDiningGroup(workBills, workSettlements, workMembers);
  const familyStats = calculateDiningGroup(familyBills, familySettlements, familyMembers);
  const combinedStats = buildUnifiedCombinedDiningStats(workStats, familyStats, diningSettlements);
  const totalDebtReceivable = combinedStats.totalDebtReceivable || 0;
  const badDebtReceivable = combinedStats.totalBadDebtReceivable || 0;
  const collectibleDebtReceivable = combinedStats.totalCollectibleDebtReceivable || 0;
  const diningPayable = combinedStats.totalSurplusFund || 0;
  const externalReceivableDebt = pendingPersonalDebts
    .filter(d => d.type === 'receivable')
    .reduce((sum, d) => safeMath.add(sum, getDebtRemainingAmount(d)), 0);

  // 4. Xác định mốc thời gian theo múi giờ Việt Nam (Asia/Ho_Chi_Minh)
  const now = new Date();
  const vnDateStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(now);
  let minDateStr = vnDateStr;
  let maxDateStr = null;

  if (range === '7days') {
    const [y, m, d] = vnDateStr.split('-').map(Number);
    const d7 = new Date(Date.UTC(y, m - 1, d + 7));
    maxDateStr = d7.toISOString().slice(0, 10);
  } else if (range === '30days') {
    const [y, m, d] = vnDateStr.split('-').map(Number);
    const d30 = new Date(Date.UTC(y, m - 1, d + 30));
    maxDateStr = d30.toISOString().slice(0, 10);
  } else if (range === 'custom') {
    minDateStr = customStart || vnDateStr;
    maxDateStr = customEnd || null;
  }

  // Mặc định dueDate nếu trống: Ngày cuối cùng của tháng hiện tại (theo giờ VN/local) dạng YYYY-MM-DD
  const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0);
  const defaultEndOfMonthStr = `${endOfMonth.getFullYear()}-${String(endOfMonth.getMonth() + 1).padStart(2, '0')}-${String(endOfMonth.getDate()).padStart(2, '0')}`;

  const getSupplierDueDateStr = (sup) => {
    if (sup.dueDate) {
      try {
        return new Date(sup.dueDate).toISOString().slice(0, 10);
      } catch (e) {
        return defaultEndOfMonthStr;
      }
    }
    return defaultEndOfMonthStr;
  };

  // TÍNH NĂNG: Lọc nợ NCC theo đúng ngày đến hạn (dueDate):
  // Chỉ trừ các khoản nợ NCC đến hạn trong khung thời gian lọc (dueDate <= maxDateStr, hoặc toàn bộ nếu không giới hạn ngày).
  const dueSupplierDebts = supplierDebts.filter(sup => {
    const rem = Number(sup.remainingAmount) || 0;
    if (rem <= 0) return false;
    if (!maxDateStr) return true;
    const dueStr = getSupplierDueDateStr(sup);
    return dueStr <= maxDateStr;
  });

  const dueSupplierDebt = dueSupplierDebts.reduce((sum, s) => sum + (Number(s.remainingAmount) || 0), 0);
  const futureSupplierDebt = Math.max(0, totalAllSupplierDebt - dueSupplierDebt);

  // TÍNH NĂNG: Đánh dấu nợ dài hạn / khó đòi cho Quỹ ăn nợ tôi (Hub 2)
  // Trong filter 7 ngày, 30 ngày hoặc custom <= 30 ngày: loại trừ (trừ ra) các khoản nợ dài hạn/khó đòi khỏi phương trình thanh khoản ngắn hạn!
  let isShortTermFilter = (range === '7days' || range === '30days');
  if (range === 'custom' && maxDateStr) {
    const endD = new Date(maxDateStr);
    const startD = new Date(minDateStr);
    const diffDays = Math.round((endD - startD) / (1000 * 60 * 60 * 24));
    if (diffDays >= 0 && diffDays <= 30) {
      isShortTermFilter = true;
    }
  }
  const diningReceivable = isShortTermFilter ? collectibleDebtReceivable : totalDebtReceivable;
  const badDebtExcluded = isShortTermFilter ? badDebtReceivable : 0;

  // Lọc các khoản dự kiến trong khung thời gian yêu cầu (bao gồm Hóa Đơn Cố Định + Nợ Có Thời Hạn từ Sổ Nợ 2 Chiều)
  // Lưu ý: Nợ KHÔNG thời hạn (open_ended) cố ý KHÔNG đưa vào Timeline dự báo để tránh làm ảo/đỏ thanh khoản ngắn hạn!
  const fixedBillUpcomingItems = buildUpcomingFixedBillItems(fixedPersonalBills, vnDateStr.slice(0, 7));
  const timedDebtUpcomingItems = buildUpcomingTimedDebtItems(pendingPersonalDebts);
  let rangeUpcoming = [...upcomingTransactions, ...fixedBillUpcomingItems, ...timedDebtUpcomingItems];
  if (range === 'custom') {
    rangeUpcoming = rangeUpcoming.filter(it => {
      if (minDateStr && it.date < minDateStr) return false;
      if (maxDateStr && it.date > maxDateStr) return false;
      return true;
    });
  } else if (maxDateStr) {
    rangeUpcoming = rangeUpcoming.filter(it => it.date >= vnDateStr && it.date <= maxDateStr);
  }

  // 5. Tính toán các khoản Dự Thu / Dự Chi
  const upcomingIncome = rangeUpcoming
    .filter(it => it.type === 'income')
    .reduce((sum, it) => sum + (Number(it.amount) || 0), 0);

  const upcomingExpense = rangeUpcoming
    .filter(it => it.type === 'expense')
    .reduce((sum, it) => sum + (Number(it.amount) || 0), 0);

  // 6. CÔNG THỨC CHUẨN KẾ TOÁN HỆ THỐNG:
  // [Sức khỏe tài chính tổng thể] = [Tiền mặt thực tế] - [Nợ NCC đến hạn] + [Quỹ ăn nợ tôi] - [Dư quỹ ăn (tôi nợ)] + [Tổng Dự Thu] - [Tổng Dự Chi]
  const totalHealth = safeMath.subtract(
    safeMath.add(
      safeMath.subtract(
        safeMath.add(
          safeMath.subtract(totalPhysicalCash, dueSupplierDebt),
          diningReceivable
        ),
        diningPayable
      ),
      upcomingIncome
    ),
    upcomingExpense
  );

  // 7. Mô phỏng timeline để tìm ngày xuất hiện thiếu hụt thanh khoản sớm nhất (Running balance)
  // Quy tắc CFO thực tế:
  // - Trong cùng 1 ngày (date), ưu tiên cộng toàn bộ các khoản Dự Thu (income: Lương về, thu nợ...) TRƯỚC khi trừ Dự Chi (expense).
  // - Các khoản Nợ NCC đến hạn được trừ đúng vào ngày dueDate của NCC đó thay vì trừ sớm trước ngày nhận lương.
  const compareProjectionItems = (a, b) => {
    const dateCmp = String(a.date || '').localeCompare(String(b.date || ''));
    if (dateCmp !== 0) return dateCmp;
    const rankA = a.type === 'income' ? 0 : 1;
    const rankB = b.type === 'income' ? 0 : 1;
    if (rankA !== rankB) return rankA - rankB;
    return new Date(a.createdAt || 0) - new Date(b.createdAt || 0);
  };

  const datedSupplierOutflows = dueSupplierDebts.map(sup => ({
    date: getSupplierDueDateStr(sup),
    amount: Number(sup.remainingAmount) || 0,
    type: 'expense',
    hubRole: 'hub1_income',
    isSupplierDebt: true,
    createdAt: sup.createdAt || new Date()
  }));

  const sortedItems = [...rangeUpcoming].sort(compareProjectionItems);
  const overallSimItems = [...rangeUpcoming, ...datedSupplierOutflows].sort(compareProjectionItems);

  const startingNetLiquid = totalPhysicalCash + diningReceivable - diningPayable;
  let runningBalance = startingNetLiquid;
  let earliestDeficitDate = null;
  let earliestDeficitAmount = 0;

  for (const it of overallSimItems) {
    if (it.type === 'income') {
      runningBalance += (Number(it.amount) || 0);
    } else {
      runningBalance -= (Number(it.amount) || 0);
    }
    if (runningBalance < 0 && !earliestDeficitDate) {
      earliestDeficitDate = it.date;
      earliestDeficitAmount = runningBalance;
    }
  }

  if (totalHealth < 0 && !earliestDeficitDate) {
    earliestDeficitDate = overallSimItems.length > 0 ? overallSimItems[overallSimItems.length - 1].date : vnDateStr;
    earliestDeficitAmount = totalHealth;
  }

  // 8. Mô phỏng thanh khoản cho từng Hub trong khung thời gian đã chọn
  const hubRoles = ['hub1_income', 'hub2_dining', 'hub3_family', 'hub4_personal'];
  const hubResults = {};
  const alerts = [];

  const hubNames = {
    hub1_income: 'Hub 1: Thu Nhập & Kinh Doanh',
    hub2_dining: 'Hub 2: Quỹ Ứng Ăn Nhóm',
    hub3_family: 'Hub 3: Quỹ Gia Đình (6 người)',
    hub4_personal: 'Hub 4: Cá Nhân & Tiết Kiệm'
  };

  hubRoles.forEach(role => {
    const rawCash = hubs[role].balance || 0;
    const supDebt = (role === 'hub1_income') ? dueSupplierDebt : 0;
    const curBal = (role === 'hub1_income') ? (rawCash - supDebt) : rawCash;
    const hItems = sortedItems.filter(it => it.hubRole === role);
    const inc = hItems.filter(it => it.type === 'income').reduce((s, it) => s + (Number(it.amount) || 0), 0);
    const exp = hItems.filter(it => it.type === 'expense').reduce((s, it) => s + (Number(it.amount) || 0), 0);
    const projBal = curBal + inc - exp;

    // Mô phỏng dòng chảy theo ngày của từng Hub: bắt đầu từ tiền mặt thực tế của Hub,
    // cộng Dự Thu trước rồi mới trừ Dự Chi & Hạn nợ NCC trong cùng ngày
    const hSimItems = role === 'hub1_income'
      ? [...hItems, ...datedSupplierOutflows].sort(compareProjectionItems)
      : [...hItems].sort(compareProjectionItems);

    let rBal = rawCash;
    let hEarliestDate = null;
    let hEarliestAmt = 0;

    for (const it of hSimItems) {
      if (it.type === 'income') rBal += (Number(it.amount) || 0);
      else rBal -= (Number(it.amount) || 0);

      if (rBal < 0 && !hEarliestDate) {
        hEarliestDate = it.date;
        hEarliestAmt = rBal;
      }
    }

    if (projBal < 0 && !hEarliestDate) {
      hEarliestDate = hSimItems.length > 0 ? hSimItems[hSimItems.length - 1].date : vnDateStr;
      hEarliestAmt = projBal;
    }

    const isDeficit = (projBal < 0) || (hEarliestDate !== null);

    hubResults[role] = {
      hubRole: role,
      hubName: hubNames[role],
      rawCash,
      supplierDebt: supDebt,
      currentBalance: curBal,
      totalIncome: inc,
      totalExpense: exp,
      projectedBalance: projBal,
      isDeficit,
      earliestDeficitDate: hEarliestDate,
      earliestDeficitAmount: hEarliestAmt,
      itemCount: hItems.length
    };

    if (isDeficit) {
      alerts.push({
        hubRole: role,
        hubName: hubNames[role],
        currentBalance: curBal,
        projectedBalance: projBal,
        earliestDeficitDate: hEarliestDate || (sortedItems.length > 0 ? sortedItems[0].date : vnDateStr),
        earliestDeficitAmount: hEarliestAmt || projBal
      });
    }
  });

  const isTotalDeficit = (totalHealth < 0) || (earliestDeficitDate !== null);

  let rangeLabel = 'Toàn bộ thời gian';
  if (range === '7days') rangeLabel = '7 ngày tới';
  else if (range === '30days') rangeLabel = '30 ngày tới';
  else if (range === 'custom') {
    const formatVn = (s) => {
      const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})/);
      return m ? `${m[3]}/${m[2]}/${m[1]}` : s;
    };
    rangeLabel = `${formatVn(minDateStr)} ➔ ${maxDateStr ? formatVn(maxDateStr) : 'nay'}`;
  }

  return {
    range,
    rangeLabel,
    startDate: minDateStr,
    endDate: maxDateStr,
    operands: {
      actualCash: totalPhysicalCash,
      supplierDebt: dueSupplierDebt,
      totalAllSupplierDebt,
      futureSupplierDebt,
      diningReceivable,
      diningPayable,
      upcomingIncome,
      upcomingExpense,
      badDebtExcluded,
      totalDebtReceivable,
      collectibleDebtReceivable,
      badDebtReceivable,
      badDebtCount: combinedStats.badDebtCount || 0,
      debtCount: isShortTermFilter ? (combinedStats.collectibleDebtCount || 0) : (combinedStats.debtCount || 0),
      totalDebtCount: combinedStats.debtCount || 0,
      surplusCount: combinedStats.surplusCount || 0,
      cashLayers: computeCashLayers(
        accounts,
        dueSupplierDebt,
        diningPayable,
        diningReceivable,
        externalReceivableDebt
      )
    },
    totalHealth,
    projectedBalance: totalHealth,
    isDeficit: isTotalDeficit,
    earliestDeficitDate,
    earliestDeficitAmount,
    hubs: hubResults,
    alerts
  };
}

// Endpoint trả về kết quả Sức khỏe tài chính tổng thể + Operands đồng bộ cho Frontend
app.get('/api/projection-health', authenticateToken, async (req, res) => {
  try {
    const range = req.query.range || 'all';
    const startDate = req.query.startDate;
    const endDate = req.query.endDate;
    const health = await calculateProjectionHealth(range, startDate, endDate);
    res.json({ success: true, ...health });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== DỰ BÁO DÒNG TIỀN TƯƠNG LAI (CASH FLOW PROJECTION) ====================
// Helper xử lý chu kỳ tháng (YYYY-MM) và liên kết Hóa Đơn Cố Định (Hub 4) vào Dự Thu / Dự Chi
function getVietnamMonthKey(dateObj = new Date()) {
  const vnStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(dateObj);
  return vnStr.slice(0, 7);
}

function getNextMonthKey(monthKey) {
  const [y, m] = String(monthKey || getVietnamMonthKey()).split('-').map(Number);
  if (!y || !m) return getVietnamMonthKey();
  const nextY = m === 12 ? y + 1 : y;
  const nextM = m === 12 ? 1 : m + 1;
  return `${nextY}-${String(nextM).padStart(2, '0')}`;
}

function getBillMonthDateStr(monthKey, dueDay = 5) {
  const [y, m] = String(monthKey || getVietnamMonthKey()).split('-').map(Number);
  const maxDay = new Date(y, m, 0).getDate() || 28;
  const clampedDay = Math.min(maxDay, Math.max(1, Number(dueDay) || 5));
  return `${y}-${String(m).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
}

function isFixedBillPaidInMonth(bill, monthKey) {
  if (!bill || !monthKey) return false;
  const history = Array.isArray(bill.monthlyHistory) ? bill.monthlyHistory : [];
  const entry = history.find(h => h.monthKey === monthKey);
  if (entry) {
    return entry.status === 'paid';
  }
  // Fallback cho dữ liệu cũ chưa có monthlyHistory
  if (bill.status === 'paid') {
    const paidMk = (bill.paidDate && bill.paidDate.length >= 7) ? bill.paidDate.slice(0, 7) : getVietnamMonthKey();
    return paidMk === monthKey;
  }
  return false;
}

function buildUpcomingFixedBillItems(fixedBills = [], currentMonthKey = getVietnamMonthKey()) {
  const nextMonthKey = getNextMonthKey(currentMonthKey);
  const results = [];

  for (const bill of (fixedBills || [])) {
    if (!bill || bill.type !== 'fixed_bill') continue;
    const amt = Number(bill.amount) || 0;
    if (amt <= 0) continue;

    // Nếu tháng hiện tại chưa thanh toán -> hiện kỳ tháng hiện tại.
    // Nếu tháng hiện tại đã thanh toán -> tự động chuyển sang kỳ tháng kế tiếp (nếu tháng kế tiếp chưa thanh toán).
    let targetMonthKey = null;
    if (!isFixedBillPaidInMonth(bill, currentMonthKey)) {
      targetMonthKey = currentMonthKey;
    } else if (!isFixedBillPaidInMonth(bill, nextMonthKey)) {
      targetMonthKey = nextMonthKey;
    }

    if (!targetMonthKey) continue;

    const [yyyy, mm] = targetMonthKey.split('-');
    const dateStr = getBillMonthDateStr(targetMonthKey, bill.dueDay || 5);
    const monthEntry = (bill.monthlyHistory || []).find(h => h.monthKey === targetMonthKey);
    const chosenAcc = monthEntry?.paidAccount || bill.paidAccount || 'Vietcombank';

    results.push({
      _id: `fixed_bill_${bill._id}_${targetMonthKey}`,
      fixedBillId: bill._id,
      monthKey: targetMonthKey,
      title: `${bill.title} (Kỳ T${mm}/${yyyy})`,
      rawTitle: bill.title,
      amount: amt,
      type: 'expense',
      hubRole: 'hub4_personal',
      accountName: chosenAcc,
      date: dateStr,
      dueDay: bill.dueDay || 5,
      notes: bill.notes
        ? `${bill.notes} • [Hóa đơn cố định T${mm}/${yyyy}]`
        : `[Hóa đơn cố định định kỳ ngày ${bill.dueDay || 5} - Kỳ T${mm}/${yyyy}]`,
      source: 'fixed_bill',
      isFixedBill: true,
      status: 'pending',
      createdAt: bill.createdAt || new Date()
    });
  }

  return results;
}

app.get('/api/upcoming', authenticateToken, async (req, res) => {
  try {
    const [upcoming, supplierDebts, fixedBills, pendingPersonalDebts] = await Promise.all([
      UpcomingTransaction.find().sort({ date: 1, createdAt: 1 }).lean(),
      SupplierDebt.find({
        $or: [
          { status: { $in: ['pending', 'partial'] } },
          { remainingAmount: { $gt: 0 } }
        ]
      }).lean(),
      PersonalExpense.find({ type: 'fixed_bill' }).sort({ dueDay: 1, createdAt: 1 }).lean(),
      Debt.find({ status: 'pending' }).lean()
    ]);

    // Mặc định dueDate nếu trống: Ngày cuối cùng của tháng hiện tại (theo giờ VN/local) dạng YYYY-MM-DD
    const now = new Date();
    const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    const defaultEndOfMonthStr = `${endOfMonth.getFullYear()}-${String(endOfMonth.getMonth() + 1).padStart(2, '0')}-${String(endOfMonth.getDate()).padStart(2, '0')}`;

    // Ánh xạ nợ NCC sang danh sách "Dự Chi" (Cash Outflow) theo dueDate
    const supplierOutflowItems = supplierDebts
      .filter(sup => (Number(sup.remainingAmount) || 0) > 0)
      .map(sup => {
        let dateStr = defaultEndOfMonthStr;
        if (sup.dueDate) {
          try {
            dateStr = new Date(sup.dueDate).toISOString().slice(0, 10);
          } catch (e) {
            dateStr = defaultEndOfMonthStr;
          }
        }

        return {
          _id: 'supplier_debt_' + sup._id,
          supplierDebtId: sup._id,
          title: `Trả nợ NCC: ${sup.supplierName}`,
          amount: Number(sup.remainingAmount) || 0,
          type: 'expense',
          hubRole: 'hub1_income', // Nợ NCC được phân bổ cho Hub 1: Kinh doanh
          date: dateStr,
          dueDate: sup.dueDate || null,
          notes: sup.notes ? `[Hạn nợ NCC] ${sup.notes}` : `[Hạn nợ NCC: ${dateStr}]`,
          source: 'supplier_debt',
          isSupplierDebt: true,
          status: sup.status || 'pending',
          createdAt: sup.createdAt || new Date()
        };
      });

    // Ánh xạ các Hóa Đơn Cố Định hàng tháng (Hub 4) và các khoản Nợ Có Thời Hạn (Sổ Nợ 2 Chiều)
    const fixedBillOutflowItems = buildUpcomingFixedBillItems(fixedBills, getVietnamMonthKey(now));
    const timedDebtItems = buildUpcomingTimedDebtItems(pendingPersonalDebts);

    // Kết hợp và sắp xếp theo ngày tăng dần; trong cùng 1 ngày ưu tiên hiển thị Dự Thu (income) lên trước Dự Chi (expense)
    const combined = [...upcoming, ...supplierOutflowItems, ...fixedBillOutflowItems, ...timedDebtItems].sort((a, b) => {
      const cmp = (a.date || '').localeCompare(b.date || '');
      if (cmp !== 0) return cmp;
      const rankA = a.type === 'income' ? 0 : 1;
      const rankB = b.type === 'income' ? 0 : 1;
      if (rankA !== rankB) return rankA - rankB;
      return new Date(a.createdAt || 0) - new Date(b.createdAt || 0);
    });

    res.json({ success: true, upcoming: combined });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/upcoming', authenticateToken, requirePermission('manageTransactions'), async (req, res) => {
  try {
    const { title, amount, type, date, hubRole, accountName, notes } = req.body;
    if (!title || !title.trim()) {
      return res.status(400).json({ success: false, message: 'Vui lòng nhập tên khoản mục dự kiến' });
    }
    const numAmount = Number(amount);
    if (isNaN(numAmount) || numAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Số tiền dự kiến phải là số lớn hơn 0' });
    }
    if (!date) {
      return res.status(400).json({ success: false, message: 'Vui lòng chọn ngày dự kiến thực hiện' });
    }
    const validHubs = ['hub1_income', 'hub2_dining', 'hub3_family', 'hub4_personal'];
    const chosenHub = validHubs.includes(hubRole) ? hubRole : 'hub1_income';
    const chosenType = (type === 'income') ? 'income' : 'expense';

    const item = await UpcomingTransaction.create({
      title: title.trim(),
      amount: numAmount,
      type: chosenType,
      date: String(date).trim(),
      hubRole: chosenHub,
      accountName: accountName ? String(accountName).trim() : '',
      notes: notes ? String(notes).trim() : '',
      createdBy: req.user?.username || 'admin'
    });

    res.json({ success: true, item });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.put('/api/upcoming/:id', authenticateToken, requirePermission('manageTransactions'), async (req, res) => {
  try {
    if (String(req.params.id).startsWith('supplier_debt_')) {
      return res.status(400).json({
        success: false,
        message: 'Khoản nợ NCC này được đồng bộ từ Hũ Tiền Hàng NCC. Vui lòng chỉnh sửa trực tiếp tại mục Hũ Tiền Hàng Nợ Từng NCC!'
      });
    }

    const { title, amount, type, date, hubRole, accountName, notes } = req.body;
    if (!title || !title.trim()) {
      return res.status(400).json({ success: false, message: 'Vui lòng nhập tên khoản mục dự kiến' });
    }
    const numAmount = Number(amount);
    if (isNaN(numAmount) || numAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Số tiền dự kiến phải là số lớn hơn 0' });
    }
    if (!date) {
      return res.status(400).json({ success: false, message: 'Vui lòng chọn ngày dự kiến thực hiện' });
    }

    const validHubs = ['hub1_income', 'hub2_dining', 'hub3_family', 'hub4_personal'];
    const chosenHub = validHubs.includes(hubRole) ? hubRole : 'hub1_income';
    const chosenType = (type === 'income') ? 'income' : 'expense';

    const updateData = {
      title: title.trim(),
      amount: numAmount,
      type: chosenType,
      date: String(date).trim(),
      hubRole: chosenHub,
      notes: notes !== undefined ? String(notes).trim() : ''
    };
    if (accountName !== undefined) {
      updateData.accountName = String(accountName).trim();
    }

    const item = await UpcomingTransaction.findByIdAndUpdate(
      req.params.id,
      updateData,
      { new: true, runValidators: true }
    );

    if (!item) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy khoản dự kiến để cập nhật' });
    }

    res.json({ success: true, item });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Hoàn tất khoản Dự Thu / Dự Chi & Hạch toán cộng/trừ trực tiếp vào Ngân hàng + Sổ Giao Dịch Tổng
app.post('/api/upcoming/:id/complete', authenticateToken, requirePermission('manageTransactions'), async (req, res) => {
  try {
    if (String(req.params.id).startsWith('supplier_debt_')) {
      return res.status(400).json({
        success: false,
        message: 'Khoản nợ NCC này được liên kết tự động từ Hũ Tiền Hàng Nợ NCC. Vui lòng sử dụng nút "Trả nợ NCC" để thanh toán!'
      });
    }

    // Nếu là Khoản Nợ Có Thời Hạn (personal_debt_<debtId>) được hoàn tất trực tiếp từ Timeline Dự Thu / Dự Chi:
    const debtMatch = String(req.params.id).match(/^personal_debt_([a-fA-F0-9]{24})$/);
    if (debtMatch) {
      const [, debtId] = debtMatch;
      const debt = await Debt.findById(debtId);
      if (!debt) {
        return res.status(404).json({ success: false, message: 'Không tìm thấy khoản nợ liên kết' });
      }
      const {
        accountName,
        syncToAccount = true,
        amount,
        date
      } = req.body || {};

      const remaining = getDebtRemainingAmount(debt);
      const finalAmount = amount !== undefined ? Math.max(0, Number(amount) || 0) : remaining;
      const finalDate = (date || new Date().toISOString().slice(0, 10)).trim();
      const cleanAcc = accountName !== undefined ? String(accountName || '').trim() : String(debt.settledAccount || '').trim();
      const shouldSync = syncToAccount !== false && Boolean(cleanAcc);

      if (finalAmount > 0 && finalAmount < remaining) {
        // Trả / Thu 1 phần ngay từ Timeline
        await recordPartialDebtPayment(debt, {
          payAmount: finalAmount,
          accountName: cleanAcc,
          syncToAccount: shouldSync,
          dateStr: finalDate,
          note: 'Thanh toán 1 phần từ Timeline'
        });
        await debt.save();
        return res.json({
          success: true,
          item: debt,
          message: `✓ Đã ${debt.type === 'receivable' ? 'thu' : 'trả'} 1 phần ${finalAmount.toLocaleString('vi-VN')}đ cho "${debt.personName}" (Còn lại: ${getDebtRemainingAmount(debt).toLocaleString('vi-VN')}đ)`
        });
      }

      await applyDebtSettlementState(debt, {
        targetStatus: 'paid',
        accountName: cleanAcc,
        syncToAccount: shouldSync,
        dateStr: finalDate
      });
      await debt.save();

      return res.json({
        success: true,
        item: debt,
        message: `✓ Đã tất toán khoản nợ "${debt.personName}" & đồng bộ về Sổ Nợ 2 Chiều!`
      });
    }

    // Nếu là Hóa Đơn Cố Định hàng tháng (fixed_bill_<billId>_<monthKey>) được thanh toán từ mục Dự Thu / Dự Chi:
    // Đồng bộ 2 chiều: đánh dấu Đã Thanh Toán ngay trong Sổ Hóa Đơn Cố Định (Hub 4) cho kỳ tháng đó + trừ số dư Ngân hàng + ghi Sổ Giao Dịch!
    const fixedMatch = String(req.params.id).match(/^fixed_bill_([a-fA-F0-9]{24})_(\d{4}-\d{2})$/);
    if (fixedMatch) {
      const [, billId, monthKey] = fixedMatch;
      const bill = await PersonalExpense.findById(billId);
      if (!bill) {
        return res.status(404).json({ success: false, message: 'Không tìm thấy hóa đơn cố định liên kết' });
      }
      const {
        accountName,
        syncToAccount = true,
        amount,
        date
      } = req.body || {};

      const finalAmount = Math.max(0, Number(amount !== undefined ? amount : bill.amount) || 0);
      const finalDate = (date || new Date().toISOString().slice(0, 10)).trim();
      const cleanAcc = (accountName || bill.paidAccount || 'Vietcombank').trim();
      const shouldDeduct = syncToAccount !== false && Boolean(cleanAcc) && finalAmount > 0;

      await setFixedBillMonthStatus(bill, monthKey, {
        status: 'paid',
        paidAccount: cleanAcc,
        deductFromAccount: shouldDeduct,
        paidDate: finalDate,
        amount: finalAmount
      });
      await bill.save();

      return res.json({
        success: true,
        item: bill,
        message: shouldDeduct
          ? `Đã thanh toán "${bill.title}" (Kỳ ${monthKey}) & trừ ${finalAmount.toLocaleString('vi-VN')}đ tại ${cleanAcc} (Đã đồng bộ sang Hóa Đơn Cố Định Hub 4)`
          : `Đã đánh dấu thanh toán "${bill.title}" (Kỳ ${monthKey}) & đồng bộ sang Hóa Đơn Cố Định Hub 4`
      });
    }

    const item = await UpcomingTransaction.findById(req.params.id);
    if (!item) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy khoản dự kiến' });
    }

    const {
      accountName,
      syncToAccount = true,
      amount,
      date,
      hubRole,
      impactsWeeklyLimit = false,
      note
    } = req.body || {};

    const finalAmount = Math.max(0, Number(amount !== undefined ? amount : item.amount) || 0);
    const finalType = item.type === 'income' ? 'income' : 'expense';
    const finalDate = (date || new Date().toISOString().slice(0, 10)).trim();
    const validHubs = ['hub1_income', 'hub2_dining', 'hub3_family', 'hub4_personal'];
    const finalHubRole = validHubs.includes(hubRole) ? hubRole : (item.hubRole || 'hub1_income');
    const cleanAcc = (accountName || item.accountName || '').trim();
    const shouldSync = syncToAccount !== false && Boolean(cleanAcc) && finalAmount > 0;

    let createdTx = null;
    if (shouldSync) {
      const delta = finalType === 'income' ? finalAmount : -finalAmount;
      await adjustAccountBalance(cleanAcc, delta);

      let usingSupplierFloat = false;
      if (finalType === 'expense' && finalHubRole === 'hub1_income') {
        usingSupplierFloat = await isUsingSupplierFloat(finalAmount, finalHubRole);
      }

      const safeImpactsWeekly = (finalHubRole === 'hub4_personal' && finalType === 'expense')
        ? Boolean(impactsWeeklyLimit)
        : false;

      const baseNote = (note !== undefined ? String(note).trim() : (item.notes || '')).trim();
      const fullNotes = baseNote
        ? `${baseNote} • [Hoàn tất ${finalType === 'income' ? 'Dự Thu' : 'Dự Chi'}]`
        : `[Hoàn tất ${finalType === 'income' ? 'Dự Thu' : 'Dự Chi'}]`;

      createdTx = await Transaction.create({
        date: finalDate,
        title: item.title.trim(),
        amount: finalAmount,
        type: finalType,
        accountName: cleanAcc,
        toAccountName: '',
        category: finalType === 'income' ? 'Thu nhập' : 'Chi tiêu kế hoạch',
        hubRole: finalHubRole,
        impactsWeeklyLimit: safeImpactsWeekly,
        usingSupplierFloat,
        notes: fullNotes
      });
    }

    await UpcomingTransaction.findByIdAndDelete(item._id);

    res.json({
      success: true,
      transaction: createdTx,
      message: shouldSync
        ? `Đã hoàn tất & ${finalType === 'income' ? 'cộng' : 'trừ'} ${finalAmount.toLocaleString('vi-VN')}đ tại ${cleanAcc}`
        : 'Đã hoàn tất và gỡ khoản dự kiến khỏi danh sách'
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.delete('/api/upcoming/:id', authenticateToken, requirePermission('manageTransactions'), async (req, res) => {
  try {
    if (String(req.params.id).startsWith('supplier_debt_')) {
      return res.status(400).json({
        success: false,
        message: 'Khoản nợ NCC này được liên kết tự động từ Danh mục Nhà cung cấp theo ngày đến hạn (dueDate). Vui lòng thanh toán hoặc cập nhật tại mục Quản lý NCC!'
      });
    }
    if (String(req.params.id).startsWith('personal_debt_')) {
      return res.status(400).json({
        success: false,
        message: 'Khoản nợ có thời hạn này được đồng bộ từ Sổ Nợ 2 Chiều. Vui lòng chỉnh sửa (hoặc chuyển sang Không thời hạn) tại mục Sổ Nợ 2 Chiều!'
      });
    }
    const item = await UpcomingTransaction.findByIdAndDelete(req.params.id);
    if (!item) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy khoản dự kiến' });
    }
    res.json({ success: true, message: 'Đã hoàn tất / Xóa khoản dự kiến thành công' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ==================== 4. SỔ NỢ 2 CHIỀU (CRUD, CÓ HẠN/KHÔNG HẠN, PHÁT SINH NH, TRẢ TỪNG PHẦN & ĐỒNG BỘ NGÂN HÀNG) ====================
// Đồng bộ giao dịch PHÁT SINH lúc tạo/sửa khoản nợ:
// - Nếu chọn ngân hàng (originAccount !== ''):
//     + Họ nợ tôi (receivable): mình cho họ mượn -> TRỪ (-amount) khỏi ngân hàng
//     + Tôi nợ họ (payable): mình vay tiền họ -> CỘNG (+amount) vào ngân hàng
// - Nếu bỏ trống (originAccount === ''): chỉ ghi sổ nợ, KHÔNG thay đổi số dư ngân hàng
async function applyDebtOriginState(debt, { originAccount = '', originDate = '', prevAmount = null, prevType = null } = {}) {
  const cleanAcc = String(originAccount || '').trim();
  const txDate = String(originDate || debt.originDate || new Date().toISOString().slice(0, 10)).trim();
  const totalAmt = Math.max(0, Number(debt.amount) || 0);
  const isReceivable = debt.type === 'receivable';

  // Hoàn tác giao dịch phát sinh cũ nếu trước đó đã từng đồng bộ ngân hàng
  if (debt.originAccountSynced) {
    if (debt.originTransactionId) {
      const oldTx = await Transaction.findById(debt.originTransactionId);
      if (oldTx) {
        await adjustAccountBalance(oldTx.accountName, oldTx.type === 'income' ? -oldTx.amount : oldTx.amount);
        await Transaction.findByIdAndDelete(oldTx._id);
      }
    } else if (debt.originAccount) {
      const revAmt = prevAmount !== null ? Math.max(0, Number(prevAmount) || 0) : totalAmt;
      const revIsRec = prevType !== null ? prevType === 'receivable' : isReceivable;
      if (revAmt > 0) {
        // Receivable lúc phát sinh đã trừ (-amt) -> hoàn tác cộng (+amt); Payable lúc phát sinh đã cộng (+amt) -> hoàn tác trừ (-amt)
        await adjustAccountBalance(debt.originAccount, revIsRec ? revAmt : -revAmt);
      }
    }
    debt.originAccountSynced = false;
    debt.originTransactionId = null;
  }

  if (cleanAcc && totalAmt > 0) {
    // Cho vay (receivable) -> tiền rời ví (-totalAmt); Đi vay (payable) -> tiền vào ví (+totalAmt)
    const delta = isReceivable ? -totalAmt : totalAmt;
    const updatedAcc = await adjustAccountBalance(cleanAcc, delta);
    const accHubRole = updatedAcc?.hubRole || debt.hubRole || 'hub4_personal';
    const tx = await Transaction.create({
      date: txDate,
      title: isReceivable
        ? `Cho mượn / Ghi nợ: ${debt.personName}${debt.note ? ' (' + debt.note + ')' : ''}`
        : `Vay tiền / Ghi nợ: ${debt.personName}${debt.note ? ' (' + debt.note + ')' : ''}`,
      amount: totalAmt,
      type: isReceivable ? 'expense' : 'income',
      accountName: cleanAcc,
      category: isReceivable ? 'Cho vay / Mượn tiền' : 'Vay mượn cá nhân',
      hubRole: accHubRole,
      impactsWeeklyLimit: false,
      notes: debt.note ? `${debt.note} • [Phát sinh Sổ Nợ 2 Chiều]` : '[Phát sinh Sổ Nợ 2 Chiều]'
    });
    debt.originAccount = cleanAcc;
    debt.originDate = txDate;
    debt.originTransactionId = tx._id;
    debt.originAccountSynced = true;
  } else {
    debt.originAccount = '';
    debt.originDate = cleanAcc ? txDate : '';
    debt.originTransactionId = null;
    debt.originAccountSynced = false;
  }
}

async function recordPartialDebtPayment(debt, { payAmount, accountName = '', syncToAccount = true, dateStr, note = '' } = {}) {
  const remaining = getDebtRemainingAmount(debt);
  const amt = Math.max(0, Number(payAmount) || 0);
  if (amt <= 0) {
    const err = new Error('Số tiền thanh toán phải lớn hơn 0đ');
    err.statusCode = 400;
    throw err;
  }
  if (amt > remaining + 1) {
    const err = new Error(`Số tiền thanh toán (${Math.round(amt).toLocaleString('vi-VN')}đ) vượt quá số nợ còn lại (${Math.round(remaining).toLocaleString('vi-VN')}đ)`);
    err.statusCode = 400;
    throw err;
  }

  // Tôn trọng tuyệt đối lựa chọn BỎ TRỐNG ngân hàng (accountName === '' -> không tự fallback về Vietcombank!)
  const targetAcc = String(accountName || '').trim();
  const txDate = dateStr || new Date().toISOString().slice(0, 10);
  const isReceivable = debt.type === 'receivable';

  let txId = null;
  let synced = false;
  if (syncToAccount && targetAcc) {
    const delta = isReceivable ? amt : -amt;
    const updatedAcc = await adjustAccountBalance(targetAcc, delta);
    const accHubRole = updatedAcc?.hubRole || debt.hubRole || 'hub4_personal';
    const tx = await Transaction.create({
      date: txDate,
      title: isReceivable
        ? `Thu 1 phần nợ: ${debt.personName}${note ? ' (' + note + ')' : ''}`
        : `Trả 1 phần nợ: ${debt.personName}${note ? ' (' + note + ')' : ''}`,
      amount: amt,
      type: isReceivable ? 'income' : 'expense',
      accountName: targetAcc,
      category: isReceivable ? 'Thu hồi nợ' : 'Trả nợ cá nhân',
      hubRole: accHubRole,
      impactsWeeklyLimit: false,
      notes: note ? `${note} • [Trả từng phần Sổ Nợ 2 Chiều]` : '[Trả từng phần Sổ Nợ 2 Chiều]'
    });
    txId = tx._id;
    synced = true;
  }

  if (!Array.isArray(debt.partialPayments)) debt.partialPayments = [];
  debt.partialPayments.push({
    date: txDate,
    amount: amt,
    accountName: targetAcc,
    accountSynced: synced,
    transactionId: txId,
    note: note || ''
  });

  const newPaid = safeMath.add(Number(debt.paidAmount) || 0, amt);
  debt.paidAmount = Math.min(Number(debt.amount) || 0, newPaid);
  if (targetAcc) debt.settledAccount = targetAcc;

  if (debt.paidAmount >= (Number(debt.amount) || 0) - 0.5) {
    debt.paidAmount = Number(debt.amount) || 0;
    debt.status = 'paid';
    debt.paidDate = txDate;
  }
}

async function applyDebtSettlementState(debt, { targetStatus, accountName = '', syncToAccount = true, dateStr } = {}) {
  const nextPaid = targetStatus === 'paid';
  // Tôn trọng lựa chọn bỏ trống ngân hàng (accountName === '' -> không trừ/cộng NH)
  const targetAcc = String(accountName || '').trim();
  const shouldSync = syncToAccount !== false && Boolean(targetAcc);
  const totalAmt = Math.max(0, Number(debt.amount) || 0);
  const partialSum = (debt.partialPayments || []).reduce((s, p) => safeMath.add(s, Number(p.amount) || 0), 0);
  const txDate = dateStr || debt.paidDate || new Date().toISOString().slice(0, 10);
  const isReceivable = debt.type === 'receivable'; // receivable: Họ nợ tôi (+), payable: Tôi nợ họ (-)

  if (nextPaid) {
    // Nếu trước đó đã từng đồng bộ tất toán, hoàn tác giao dịch tất toán cũ trước khi ghi nhận mới (giữ nguyên các đợt trả góp trước)
    if (debt.accountSynced) {
      if (debt.transactionId) {
        const oldTx = await Transaction.findById(debt.transactionId);
        if (oldTx) {
          await adjustAccountBalance(oldTx.accountName, oldTx.type === 'income' ? -oldTx.amount : oldTx.amount);
          await Transaction.findByIdAndDelete(oldTx._id);
        }
      } else {
        const prevSettled = Math.max(0, safeMath.subtract(totalAmt, partialSum));
        if (prevSettled > 0 && debt.settledAccount) {
          await adjustAccountBalance(debt.settledAccount, isReceivable ? -prevSettled : prevSettled);
        }
      }
      debt.accountSynced = false;
      debt.transactionId = null;
    }

    const settleAmt = Math.max(0, safeMath.subtract(totalAmt, partialSum));
    if (shouldSync && settleAmt > 0) {
      const delta = isReceivable ? settleAmt : -settleAmt;
      const updatedAcc = await adjustAccountBalance(targetAcc, delta);
      const accHubRole = updatedAcc?.hubRole || debt.hubRole || 'hub4_personal';
      const tx = await Transaction.create({
        date: txDate,
        title: isReceivable
          ? `Thu nợ cá nhân: ${debt.personName}${debt.note ? ' (' + debt.note + ')' : ''}`
          : `Trả nợ cá nhân: ${debt.personName}${debt.note ? ' (' + debt.note + ')' : ''}`,
        amount: settleAmt,
        type: isReceivable ? 'income' : 'expense',
        accountName: targetAcc,
        category: isReceivable ? 'Thu hồi nợ' : 'Trả nợ cá nhân',
        hubRole: accHubRole,
        impactsWeeklyLimit: false,
        notes: debt.note ? `${debt.note} • [Đồng bộ Sổ Nợ 2 Chiều]` : '[Đồng bộ Sổ Nợ 2 Chiều]'
      });
      debt.transactionId = tx._id;
      debt.accountSynced = true;
    }

    debt.paidAmount = totalAmt;
    debt.status = 'paid';
    debt.settledAccount = shouldSync ? targetAcc : '';
    debt.paidDate = txDate;
  } else {
    // Hoàn tác về Chờ trả (pending) — giữ nguyên các đợt trả từng phần trước đó
    if (debt.accountSynced) {
      if (debt.transactionId) {
        const oldTx = await Transaction.findById(debt.transactionId);
        if (oldTx) {
          if (syncToAccount !== false) {
            await adjustAccountBalance(oldTx.accountName, oldTx.type === 'income' ? -oldTx.amount : oldTx.amount);
          }
          await Transaction.findByIdAndDelete(oldTx._id);
        } else if (syncToAccount !== false && debt.settledAccount) {
          const prevSettled = Math.max(0, safeMath.subtract(totalAmt, partialSum));
          if (prevSettled > 0) {
            await adjustAccountBalance(debt.settledAccount, isReceivable ? -prevSettled : prevSettled);
          }
        }
      } else if (syncToAccount !== false && debt.settledAccount) {
        const prevSettled = Math.max(0, safeMath.subtract(totalAmt, partialSum));
        if (prevSettled > 0) {
          await adjustAccountBalance(debt.settledAccount, isReceivable ? -prevSettled : prevSettled);
        }
      }
      debt.accountSynced = false;
      debt.transactionId = null;
      debt.paidDate = '';
    }
    debt.paidAmount = Math.min(totalAmt, partialSum);
    debt.status = 'pending';
    if (accountName !== undefined) debt.settledAccount = targetAcc;
  }
}

app.get('/api/debts', authenticateToken, async (req, res) => {
  try {
    const debts = await Debt.find().sort({ status: 1, termType: 1, dueDate: 1, createdAt: -1 });
    res.json({ success: true, debts });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/debts', authenticateToken, requirePermission('manageDebts'), async (req, res) => {
  try {
    const {
      personName, amount, type, termType, dueDate, hubRole, note,
      status, settledAccount, syncToAccount, paidDate,
      originAccount, originDate
    } = req.body;
    if (!personName || !personName.trim()) {
      return res.status(400).json({ success: false, message: 'Vui lòng nhập tên đối tượng nợ' });
    }
    const resolvedTermType = termType === 'open_ended' ? 'open_ended' : 'timed';
    const cleanDueDate = resolvedTermType === 'timed'
      ? (dueDate && String(dueDate).trim() ? String(dueDate).trim() : new Date().toISOString().slice(0, 10))
      : '';
    const validHubs = ['hub1_income', 'hub2_dining', 'hub3_family', 'hub4_personal'];
    const resolvedHub = validHubs.includes(hubRole) ? hubRole : 'hub4_personal';
    const cleanSettledAcc = String(settledAccount || '').trim();
    const cleanOriginAcc = String(originAccount || '').trim();

    const debt = new Debt({
      personName: personName.trim(),
      amount: Math.max(0, Number(amount) || 0),
      paidAmount: 0,
      type: type || 'receivable',
      termType: resolvedTermType,
      dueDate: cleanDueDate,
      hubRole: resolvedHub,
      settledAccount: cleanSettledAcc,
      originAccount: cleanOriginAcc,
      originDate: originDate ? String(originDate).trim() : '',
      note: note || '',
      status: 'pending'
    });

    // Đồng bộ ngân hàng PHÁT SINH lúc tạo khoản nợ nếu người dùng chọn ngân hàng (bỏ trống -> không đụng NH)
    if (cleanOriginAcc) {
      await applyDebtOriginState(debt, {
        originAccount: cleanOriginAcc,
        originDate: originDate || new Date().toISOString().slice(0, 10)
      });
    }

    if (status === 'paid') {
      await applyDebtSettlementState(debt, {
        targetStatus: 'paid',
        accountName: cleanSettledAcc,
        syncToAccount: syncToAccount !== false && Boolean(cleanSettledAcc),
        dateStr: paidDate || cleanDueDate || new Date().toISOString().slice(0, 10)
      });
    }

    await debt.save();
    res.json({ success: true, debt });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.put('/api/debts/:id', authenticateToken, requirePermission('manageDebts'), async (req, res) => {
  try {
    const {
      personName, amount, type, termType, dueDate, hubRole, note,
      status, settledAccount, syncToAccount, paidDate,
      originAccount, originDate
    } = req.body;
    const debt = await Debt.findById(req.params.id);
    if (!debt) return res.status(404).json({ success: false, message: 'Không tìm thấy khoản nợ' });

    const prevAmount = Number(debt.amount) || 0;
    const prevType = debt.type;
    const prevOriginAcc = debt.originAccount || '';
    const prevOriginDate = debt.originDate || '';

    if (personName) debt.personName = personName.trim();
    if (amount !== undefined) debt.amount = Math.max(0, Number(amount) || 0);
    if (type) debt.type = type;
    if (termType === 'timed' || termType === 'open_ended') {
      debt.termType = termType;
      if (termType === 'open_ended') {
        debt.dueDate = '';
      } else if (dueDate !== undefined) {
        debt.dueDate = String(dueDate || '').trim() || new Date().toISOString().slice(0, 10);
      } else if (!debt.dueDate) {
        debt.dueDate = new Date().toISOString().slice(0, 10);
      }
    } else if (dueDate !== undefined) {
      debt.dueDate = String(dueDate || '').trim();
    }
    const validHubs = ['hub1_income', 'hub2_dining', 'hub3_family', 'hub4_personal'];
    if (validHubs.includes(hubRole)) debt.hubRole = hubRole;
    if (note !== undefined) debt.note = note;

    // Cập nhật giao dịch phát sinh nếu người dùng đổi ngân hàng phát sinh / số tiền / chiều nợ / ngày phát sinh
    const nextOriginAcc = originAccount !== undefined ? String(originAccount || '').trim() : prevOriginAcc;
    const nextOriginDate = originDate !== undefined ? String(originDate || '').trim() : prevOriginDate;
    const originChanged = (
      nextOriginAcc !== prevOriginAcc ||
      (nextOriginAcc && nextOriginDate !== prevOriginDate) ||
      (debt.originAccountSynced && (Number(debt.amount) !== prevAmount || debt.type !== prevType))
    );
    if (originChanged) {
      await applyDebtOriginState(debt, {
        originAccount: nextOriginAcc,
        originDate: nextOriginDate || new Date().toISOString().slice(0, 10),
        prevAmount,
        prevType
      });
    }

    const targetStatus = status || debt.status;
    const nextSettledAcc = settledAccount !== undefined ? String(settledAccount || '').trim() : (debt.settledAccount || '');
    const shouldSyncSettlement = targetStatus === 'pending'
      ? true
      : (syncToAccount !== false && Boolean(nextSettledAcc));
    await applyDebtSettlementState(debt, {
      targetStatus,
      accountName: nextSettledAcc,
      syncToAccount: shouldSyncSettlement,
      dateStr: paidDate || debt.paidDate || new Date().toISOString().slice(0, 10)
    });

    await debt.save();
    res.json({ success: true, debt });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Thanh toán / Thu hồi từng phần (Trả góp) trên Sổ Nợ 2 Chiều
app.post('/api/debts/:id/partial-pay', authenticateToken, requirePermission('manageDebts'), async (req, res) => {
  try {
    const debt = await Debt.findById(req.params.id);
    if (!debt) return res.status(404).json({ success: false, message: 'Không tìm thấy khoản nợ' });
    if (debt.status === 'paid') {
      return res.status(400).json({ success: false, message: 'Khoản nợ này đã tất toán xong!' });
    }

    const { amount, accountName, syncToAccount, date, note } = req.body || {};
    const cleanAcc = String(accountName || '').trim();
    const shouldSync = syncToAccount !== false && Boolean(cleanAcc);
    await recordPartialDebtPayment(debt, {
      payAmount: amount,
      accountName: cleanAcc,
      syncToAccount: shouldSync,
      dateStr: date || new Date().toISOString().slice(0, 10),
      note: note || ''
    });

    await debt.save();
    const rem = getDebtRemainingAmount(debt);
    const accTag = shouldSync ? ` qua ${cleanAcc}` : ' (không cộng/trừ NH)';
    res.json({
      success: true,
      debt,
      remainingAmount: rem,
      message: rem <= 0
        ? `✓ Đã tất toán xong khoản nợ với ${debt.personName}${accTag}!`
        : `✓ Đã ${debt.type === 'receivable' ? 'thu' : 'trả'} ${Math.round(Number(amount) || 0).toLocaleString('vi-VN')}đ cho ${debt.personName}${accTag} (Còn lại: ${Math.round(rem).toLocaleString('vi-VN')}đ)`
    });
  } catch (err) {
    res.status(err.statusCode || 400).json({ success: false, message: err.message, error: err.message });
  }
});

app.patch('/api/debts/:id/toggle-status', authenticateToken, requirePermission('manageDebts'), async (req, res) => {
  try {
    const debt = await Debt.findById(req.params.id);
    if (!debt) return res.status(404).json({ success: false, message: 'Không tìm thấy khoản nợ' });

    const { accountName, syncToAccount, date, status } = req.body || {};
    const targetStatus = status ? status : (debt.status === 'paid' ? 'pending' : 'paid');
    const cleanAcc = accountName !== undefined ? String(accountName || '').trim() : (debt.settledAccount || '');
    const shouldSync = targetStatus === 'pending' ? (syncToAccount !== false) : (syncToAccount !== false && Boolean(cleanAcc));

    await applyDebtSettlementState(debt, {
      targetStatus,
      accountName: cleanAcc,
      syncToAccount: shouldSync,
      dateStr: date || new Date().toISOString().slice(0, 10)
    });

    await debt.save();
    res.json({
      success: true,
      debt,
      message: debt.status === 'paid'
        ? (debt.settledAccount
          ? `✓ Đã tất toán khoản nợ của ${debt.personName} (${debt.type === 'receivable' ? 'Cộng vào' : 'Trừ từ'} ${debt.settledAccount})!`
          : `✓ Đã đánh dấu tất toán khoản nợ của ${debt.personName} (không cộng/trừ ngân hàng)!`)
        : `↩️ Đã chuyển khoản nợ của ${debt.personName} về trạng thái Chờ trả!`
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Chuyển trạng thái hàng loạt cho Sổ Nợ 2 Chiều (hỗ trợ chọn ngân hàng HOẶC bỏ trống)
app.post('/api/debts/batch-settle', authenticateToken, requirePermission('manageDebts'), async (req, res) => {
  try {
    const { debtIds, action, accountName, syncToAccount, date } = req.body;
    if (!Array.isArray(debtIds) || debtIds.length === 0) {
      return res.status(400).json({ success: false, message: 'Vui lòng chọn ít nhất 1 khoản nợ' });
    }
    const targetStatus = action === 'pending' ? 'pending' : 'paid';
    const targetAcc = String(accountName || '').trim();
    const shouldSync = targetStatus === 'pending' ? (syncToAccount !== false) : (syncToAccount !== false && Boolean(targetAcc));
    const txDate = date || new Date().toISOString().slice(0, 10);

    const debts = await Debt.find({ _id: { $in: debtIds } });
    let processedCount = 0;

    for (const debt of debts) {
      if (targetStatus === 'paid' && debt.status === 'paid') continue;
      if (targetStatus === 'pending' && debt.status === 'pending') continue;

      await applyDebtSettlementState(debt, {
        targetStatus,
        accountName: targetAcc,
        syncToAccount: shouldSync,
        dateStr: txDate
      });
      await debt.save();
      processedCount++;
    }

    res.json({
      success: true,
      processedCount,
      message: targetStatus === 'paid'
        ? (shouldSync
          ? `✓ Đã tất toán ${processedCount} khoản nợ qua tài khoản ${targetAcc}!`
          : `✓ Đã tất toán ${processedCount} khoản nợ (không cộng/trừ ngân hàng)!`)
        : `↩️ Đã chuyển ${processedCount} khoản nợ về trạng thái Chờ trả!`
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.delete('/api/debts/:id', authenticateToken, requirePermission('manageDebts'), async (req, res) => {
  try {
    const debt = await Debt.findById(req.params.id);
    if (!debt) return res.status(404).json({ success: false, message: 'Không tìm thấy khoản nợ' });

    // Hoàn tác giao dịch phát sinh ban đầu (nếu có chọn ngân hàng lúc tạo khoản nợ)
    if (debt.originAccountSynced) {
      await applyDebtOriginState(debt, { originAccount: '' });
    }

    // Nếu khoản nợ đã từng cộng/trừ vào tài khoản ngân hàng (tất toán hoặc trả từng phần), hoàn tác trước khi xóa
    if (debt.status === 'paid' && debt.accountSynced) {
      await applyDebtSettlementState(debt, { targetStatus: 'pending', syncToAccount: true });
    }
    for (const pp of (debt.partialPayments || [])) {
      if (pp.accountSynced) {
        if (pp.transactionId) {
          const ppTx = await Transaction.findById(pp.transactionId);
          if (ppTx) {
            await adjustAccountBalance(ppTx.accountName, ppTx.type === 'income' ? -ppTx.amount : ppTx.amount);
            await Transaction.findByIdAndDelete(ppTx._id);
          }
        } else if ((Number(pp.amount) || 0) > 0) {
          const isRec = debt.type === 'receivable';
          await adjustAccountBalance(pp.accountName || 'Vietcombank', isRec ? -pp.amount : pp.amount);
        }
      }
    }

    await Debt.findByIdAndDelete(req.params.id);
    res.json({ success: true, message: 'Đã xóa khoản nợ' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ==================== 5. ĐƠN DỊCH VỤ / BÁN HÀNG CRUD (CÔNG NỢ KHÁCH & VỐN NCC) ====================
async function reconcileSupplierDebtFromOrders(supplierName, supplierKey, { allowZeroWhenNoOrders = false } = {}) {
  const sName = (supplierName || '').trim();
  const sKey = supplierKey || (sName ? normalizeKey(sName) : '');
  if (!sKey) return null;

  const orders = await ServiceOrder.find({
    $or: [
      { supplierKey: sKey },
      ...(sName ? [{ supplierName: { $regex: new RegExp(`^${escapeRegex(sName)}$`, 'i') } }] : [])
    ]
  }).lean();

  if (orders.length === 0 && !allowZeroWhenNoOrders) {
    return null;
  }

  const unpaidCost = orders
    .filter(o => !(o.supplierPaid === true || o.supplierPaymentStatus === 'completed'))
    .reduce((sum, o) => sum + Math.max(0, Number(o.costPrice) || 0), 0);

  const paidCost = orders
    .filter(o => o.supplierPaid === true || o.supplierPaymentStatus === 'completed')
    .reduce((sum, o) => sum + Math.max(0, Number(o.costPrice) || 0), 0);

  const totalCost = unpaidCost + paidCost;

  let sup = await SupplierDebt.findOne({
    $or: [
      { supplierKey: sKey },
      ...(sName ? [{ supplierName: { $regex: new RegExp(`^${escapeRegex(sName)}$`, 'i') } }] : [])
    ]
  });

  if (sup) {
    const unappliedDirectPaid = (sup.paymentHistory || [])
      .filter(p => !p.appliedToOrders)
      .reduce((sum, p) => sum + Math.max(0, Number(p.amount) || 0), 0);
    sup.supplierKey = sKey;
    if (sName && !sup.supplierName) sup.supplierName = sName;
    sup.paidAmount = paidCost + unappliedDirectPaid;
    sup.totalAmount = totalCost;
    sup.remainingAmount = Math.max(0, unpaidCost - unappliedDirectPaid);
    await sup.save();
    return sup;
  } else if (totalCost > 0) {
    sup = await SupplierDebt.create({
      supplierName: sName || sKey,
      supplierKey: sKey,
      totalAmount: totalCost,
      paidAmount: paidCost,
      remainingAmount: unpaidCost
    });
    return sup;
  }
  return null;
}

async function adjustSupplierDebtPot(supplierName, supplierKey, deltaAmount) {
  const delta = Number(deltaAmount) || 0;
  const sName = (supplierName || '').trim();
  const sKey = supplierKey || (sName ? normalizeKey(sName) : '');
  if (!sKey) return null;

  // Nếu NCC có đơn hàng lẻ trong ServiceOrder, tính chuẩn 100% từ danh sách đơn hàng lẻ
  const synced = await reconcileSupplierDebtFromOrders(sName, sKey);
  if (synced) return synced;
  if (delta === 0) return null;

  let sup = await SupplierDebt.findOne({
    $or: [
      { supplierKey: sKey },
      ...(sName ? [{ supplierName: { $regex: new RegExp(`^${escapeRegex(sName)}$`, 'i') } }] : [])
    ]
  });

  if (sup) {
    sup.remainingAmount = Math.max(0, (sup.remainingAmount || 0) + delta);
    sup.supplierKey = sKey;
    if (sName && !sup.supplierName) sup.supplierName = sName;
    await sup.save();
    return sup;
  } else if (delta > 0) {
    sup = await SupplierDebt.create({
      supplierName: sName || sKey,
      supplierKey: sKey,
      totalAmount: delta,
      remainingAmount: delta
    });
    return sup;
  }
  return null;
}

async function applyOrderCustomerPaymentState(order, { customerPaid, receivedAccount, syncToAccount = true, dateStr } = {}) {
  const nextPaid = Boolean(customerPaid);
  const targetAcc = (receivedAccount || order.receivedAccount || 'Vietcombank').trim();
  const saleAmt = Math.max(0, Number(order.salePrice) || 0);
  const txDate = dateStr || order.customerPaidDate || order.date || new Date().toISOString().slice(0, 10);

  if (nextPaid) {
    // Nếu trước đó đơn này đã cộng tiền vào ngân hàng, hoàn tác giao dịch cũ trước khi cập nhật lại
    if (order.customerAccountSynced) {
      if (order.customerTransactionId) {
        const oldTx = await Transaction.findById(order.customerTransactionId);
        if (oldTx) {
          await adjustAccountBalance(oldTx.accountName, -oldTx.amount);
          await Transaction.findByIdAndDelete(oldTx._id);
        }
      } else if (saleAmt > 0) {
        await adjustAccountBalance(order.receivedAccount || 'Vietcombank', -saleAmt);
      }
      order.customerAccountSynced = false;
      order.customerTransactionId = null;
    }

    if (syncToAccount && saleAmt > 0) {
      const updatedAcc = await adjustAccountBalance(targetAcc, saleAmt);
      const accHubRole = updatedAcc?.hubRole || 'hub1_income';
      const tx = await Transaction.create({
        date: txDate,
        title: `Thu tiền khách: ${order.customerName}${order.serviceName ? ' (' + order.serviceName + ')' : ''}`,
        amount: saleAmt,
        type: 'income',
        accountName: targetAcc,
        category: 'Thu tiền đơn hàng',
        hubRole: accHubRole,
        impactsWeeklyLimit: false,
        notes: order.note ? `${order.note} • [Đồng bộ Sổ Đơn Hàng]` : '[Đồng bộ Sổ Đơn Hàng]'
      });
      order.customerTransactionId = tx._id;
      order.customerAccountSynced = true;
    }

    order.customerPaid = true;
    order.customerPaidAmount = saleAmt;
    order.customerRemainingAmount = 0;
    order.customerPaymentStatus = 'completed';
    order.receivedAccount = syncToAccount ? targetAcc : '';
    order.customerPaidDate = txDate;
  } else {
    // Hoàn tác về Chưa thu tiền (Khách nợ)
    if (order.customerAccountSynced) {
      if (order.customerTransactionId) {
        const oldTx = await Transaction.findById(order.customerTransactionId);
        if (oldTx) {
          if (syncToAccount !== false) {
            await adjustAccountBalance(oldTx.accountName, -oldTx.amount);
          }
          await Transaction.findByIdAndDelete(oldTx._id);
        } else if (syncToAccount !== false && saleAmt > 0) {
          await adjustAccountBalance(order.receivedAccount || 'Vietcombank', -saleAmt);
        }
      } else if (syncToAccount !== false && saleAmt > 0) {
        await adjustAccountBalance(order.receivedAccount || 'Vietcombank', -saleAmt);
      }
      order.customerAccountSynced = false;
      order.customerTransactionId = null;
      order.customerPaidDate = '';
    }

    order.customerPaid = false;
    order.customerPaidAmount = 0;
    order.customerRemainingAmount = saleAmt;
    order.customerPaymentStatus = 'pending';
    if (receivedAccount) order.receivedAccount = targetAcc;
  }
}

async function applyOrderSupplierPaymentState(order, { supplierPaid, supplierPaidAccount, syncToAccount = true, dateStr } = {}) {
  const nextPaid = Boolean(supplierPaid);
  const targetAcc = (supplierPaidAccount || order.supplierPaidAccount || order.receivedAccount || 'Vietcombank').trim();
  const costAmt = Math.max(0, Number(order.costPrice) || 0);
  const txDate = dateStr || order.supplierPaidDate || order.date || new Date().toISOString().slice(0, 10);

  if (nextPaid) {
    // Nếu trước đó đơn này đã trừ tiền khỏi ngân hàng, hoàn tác giao dịch cũ trước khi cập nhật lại
    if (order.supplierAccountSynced) {
      if (order.supplierTransactionId) {
        const oldTx = await Transaction.findById(order.supplierTransactionId);
        if (oldTx) {
          await adjustAccountBalance(oldTx.accountName, oldTx.amount);
          await Transaction.findByIdAndDelete(oldTx._id);
        }
      } else if (costAmt > 0) {
        await adjustAccountBalance(order.supplierPaidAccount || 'Vietcombank', costAmt);
      }
      order.supplierAccountSynced = false;
      order.supplierTransactionId = null;
    }

    if (syncToAccount && costAmt > 0) {
      const updatedAcc = await adjustAccountBalance(targetAcc, -costAmt);
      const accHubRole = updatedAcc?.hubRole || 'hub1_income';
      const tx = await Transaction.create({
        date: txDate,
        title: `Trả vốn NCC (${order.supplierName || 'Đối tác'}): Đơn ${order.customerName}${order.serviceName ? ' (' + order.serviceName + ')' : ''}`,
        amount: costAmt,
        type: 'expense',
        accountName: targetAcc,
        category: 'Trả vốn NCC',
        hubRole: accHubRole,
        impactsWeeklyLimit: false,
        notes: order.note ? `${order.note} • [Đồng bộ Sổ Đơn Hàng]` : '[Đồng bộ Sổ Đơn Hàng]'
      });
      order.supplierTransactionId = tx._id;
      order.supplierAccountSynced = true;
    }

    order.supplierPaid = true;
    order.supplierPaidAmount = costAmt;
    order.supplierRemainingAmount = 0;
    order.supplierPaymentStatus = 'completed';
    order.supplierPaidAccount = syncToAccount ? targetAcc : '';
    order.supplierPaidDate = txDate;
  } else {
    // Hoàn tác về Chưa trả vốn (Nợ NCC)
    if (order.supplierAccountSynced) {
      if (order.supplierTransactionId) {
        const oldTx = await Transaction.findById(order.supplierTransactionId);
        if (oldTx) {
          if (syncToAccount !== false) {
            await adjustAccountBalance(oldTx.accountName, oldTx.amount);
          }
          await Transaction.findByIdAndDelete(oldTx._id);
        } else if (syncToAccount !== false && costAmt > 0) {
          await adjustAccountBalance(order.supplierPaidAccount || 'Vietcombank', costAmt);
        }
      } else if (syncToAccount !== false && costAmt > 0) {
        await adjustAccountBalance(order.supplierPaidAccount || 'Vietcombank', costAmt);
      }
      order.supplierAccountSynced = false;
      order.supplierTransactionId = null;
      order.supplierPaidDate = '';
    }

    order.supplierPaid = false;
    order.supplierPaidAmount = 0;
    order.supplierRemainingAmount = costAmt;
    order.supplierPaymentStatus = 'pending';
    if (supplierPaidAccount) order.supplierPaidAccount = targetAcc;
  }
}

// ==================== DANH MỤC KHÁCH HÀNG & TỔNG HỢP CÔNG NỢ KHÁCH HÀNG ====================
async function ensureCustomerRecord(rawName) {
  const cleanName = String(rawName || '').trim();
  const key = normalizeKey(cleanName);
  if (!key) return null;
  let customer = await Customer.findOne({ customerKey: key });
  if (!customer) {
    try {
      customer = await Customer.create({
        customerKey: key,
        customerName: cleanName
      });
    } catch (err) {
      // Nếu vừa có request song song tạo cùng key, đọc lại bản ghi đó
      customer = await Customer.findOne({ customerKey: key });
    }
  }
  return customer;
}

// Gom khách hàng đã lưu (Customer) + khách hàng từ các đơn hàng cũ (ServiceOrder) theo thời gian thực (không sửa DB cũ)
function buildCustomerDebtDirectory(customers = [], serviceOrders = []) {
  const map = new Map();

  for (const c of (customers || [])) {
    const key = normalizeKey(c.customerKey || c.customerName);
    if (!key) continue;
    map.set(key, {
      _id: c._id ? String(c._id) : null,
      isSaved: true,
      customerKey: key,
      customerName: String(c.customerName || '').trim(),
      phone: String(c.phone || '').trim(),
      note: String(c.note || '').trim(),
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

  for (const o of (serviceOrders || [])) {
    const rawName = String(o.customerName || '').trim();
    const key = normalizeKey(o.customerKey || rawName);
    if (!key) continue;
    let entry = map.get(key);
    if (!entry) {
      entry = {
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
      };
      map.set(key, entry);
    }

    const sale = Math.max(0, Number(o.salePrice) || 0);
    const cost = Math.max(0, Number(o.costPrice) || 0);
    const isPaid = Boolean(o.customerPaid);

    entry.totalOrders += 1;
    entry.totalSaleAmount = safeMath.add(entry.totalSaleAmount, sale);
    entry.totalCostAmount = safeMath.add(entry.totalCostAmount, cost);
    entry.totalProfit = safeMath.add(entry.totalProfit, safeMath.subtract(sale, cost));
    if (isPaid) {
      entry.paidOrdersCount += 1;
      entry.paidAmount = safeMath.add(entry.paidAmount, sale);
    } else {
      entry.unpaidOrdersCount += 1;
      entry.unpaidAmount = safeMath.add(entry.unpaidAmount, sale);
    }
    const oDate = String(o.date || '');
    if (oDate && (!entry.lastOrderDate || oDate > entry.lastOrderDate)) {
      entry.lastOrderDate = oDate;
    }
  }

  return Array.from(map.values()).sort((a, b) => {
    if (b.unpaidAmount !== a.unpaidAmount) return b.unpaidAmount - a.unpaidAmount;
    if (b.totalOrders !== a.totalOrders) return b.totalOrders - a.totalOrders;
    return a.customerName.localeCompare(b.customerName, 'vi');
  });
}

app.get('/api/customers', authenticateToken, async (req, res) => {
  try {
    const [customers, serviceOrders] = await Promise.all([
      Customer.find().sort({ customerName: 1 }),
      ServiceOrder.find().sort({ date: -1, createdAt: -1 })
    ]);
    res.json({
      success: true,
      customers: buildCustomerDebtDirectory(customers, serviceOrders)
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/customers', authenticateToken, requireAnyPermission('manageDebts', 'manageTransactions'), async (req, res) => {
  try {
    const { customerName, phone, note } = req.body || {};
    const cleanName = String(customerName || '').trim();
    if (!cleanName) {
      return res.status(400).json({ success: false, message: 'Vui lòng nhập tên khách hàng' });
    }
    const key = normalizeKey(cleanName);
    let customer = await Customer.findOne({ customerKey: key });
    let existed = false;
    if (customer) {
      existed = true;
      if (phone !== undefined && String(phone).trim()) customer.phone = String(phone).trim();
      if (note !== undefined && String(note).trim()) customer.note = String(note).trim();
      await customer.save();
    } else {
      customer = await Customer.create({
        customerKey: key,
        customerName: cleanName,
        phone: String(phone || '').trim(),
        note: String(note || '').trim()
      });
    }
    res.json({
      success: true,
      customer,
      existed,
      message: existed ? `Khách hàng "${customer.customerName}" đã tồn tại trong danh sách` : `✓ Đã lưu khách hàng mới "${customer.customerName}"`
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.put('/api/customers/:id', authenticateToken, requireAnyPermission('manageDebts', 'manageTransactions'), async (req, res) => {
  try {
    const customer = await Customer.findById(req.params.id);
    if (!customer) return res.status(404).json({ success: false, message: 'Không tìm thấy khách hàng' });
    const { customerName, phone, note } = req.body || {};
    if (customerName !== undefined && String(customerName).trim()) {
      const cleanName = String(customerName).trim();
      const nextKey = normalizeKey(cleanName);
      if (nextKey !== customer.customerKey) {
        const dup = await Customer.findOne({ customerKey: nextKey, _id: { $ne: customer._id } });
        if (dup) {
          return res.status(400).json({ success: false, message: `Đã có khách hàng tên "${dup.customerName}"` });
        }
        customer.customerKey = nextKey;
      }
      customer.customerName = cleanName;
    }
    if (phone !== undefined) customer.phone = String(phone || '').trim();
    if (note !== undefined) customer.note = String(note || '').trim();
    await customer.save();
    res.json({ success: true, customer, message: `✓ Đã cập nhật khách hàng "${customer.customerName}"` });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.post('/api/service-orders', authenticateToken, requireAnyPermission('manageDebts', 'manageTransactions'), async (req, res) => {
  try {
    const {
      customerName, serviceName, costPrice, salePrice,
      supplierName, customerPaid, supplierPaid,
      date, note, receivedAccount, supplierPaidAccount,
      syncCustomerAccount, syncSupplierAccount
    } = req.body;
    if (!customerName || !customerName.trim()) {
      return res.status(400).json({ success: false, message: 'Vui lòng nhập tên khách hàng đặt đơn' });
    }

    // Tự động tìm hoặc lưu khách hàng mới vào danh mục Customer để tổng hợp công nợ chính xác
    const customerDoc = await ensureCustomerRecord(customerName);
    const resolvedCustomerName = customerDoc ? customerDoc.customerName : customerName.trim();
    const resolvedCustomerKey = customerDoc ? customerDoc.customerKey : normalizeKey(customerName);

    const sName = (supplierName || '').trim();
    const sKey = sName ? normalizeKey(sName) : '';
    const cPrice = Math.max(0, Number(costPrice) || 0);
    const sPrice = Math.max(0, Number(salePrice) || 0);
    const cPaid = Boolean(customerPaid);
    const sPaid = Boolean(supplierPaid);
    const orderDate = date || new Date().toISOString().slice(0, 10);
    const cleanRecAcc = String(receivedAccount || '').trim();
    const cleanSupAcc = String(supplierPaidAccount || '').trim();

    const order = new ServiceOrder({
      customerName: resolvedCustomerName,
      customerKey: resolvedCustomerKey,
      customerId: customerDoc ? customerDoc._id : null,
      serviceName: (serviceName !== undefined ? String(serviceName) : '').trim(),
      costPrice: cPrice,
      salePrice: sPrice,
      supplierName: sName,
      supplierKey: sKey,
      receivedAccount: cleanRecAcc,
      supplierPaidAccount: cleanSupAcc,
      date: orderDate,
      note: (note || '').trim(),
      customerPaid: false,
      supplierPaid: false
    });

    if (cPaid) {
      await applyOrderCustomerPaymentState(order, {
        customerPaid: true,
        receivedAccount: cleanRecAcc,
        syncToAccount: syncCustomerAccount !== false && Boolean(cleanRecAcc),
        dateStr: orderDate
      });
    }

    if (sPaid) {
      await applyOrderSupplierPaymentState(order, {
        supplierPaid: true,
        supplierPaidAccount: cleanSupAcc,
        syncToAccount: syncSupplierAccount !== false && Boolean(cleanSupAcc),
        dateStr: orderDate
      });
    }

    await order.save();

    // Nếu chưa thanh toán cho NCC và có giá vốn > 0 -> tự động cộng vào Hũ tiền nợ NCC (gộp đúng NCC)
    if (!sPaid && cPrice > 0 && sKey) {
      await adjustSupplierDebtPot(sName, sKey, cPrice);
    }

    res.json({ success: true, order, customer: customerDoc, message: 'Đã lưu đơn hàng thành công' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.put('/api/service-orders/:id', authenticateToken, requireAnyPermission('manageDebts', 'manageTransactions'), async (req, res) => {
  try {
    const {
      customerName, serviceName, costPrice, salePrice,
      supplierName, customerPaid, supplierPaid,
      date, note, receivedAccount, supplierPaidAccount,
      syncCustomerAccount, syncSupplierAccount
    } = req.body;
    const oldOrder = await ServiceOrder.findById(req.params.id);
    if (!oldOrder) return res.status(404).json({ success: false, message: 'Không tìm thấy đơn hàng' });

    const rawCustName = (customerName || oldOrder.customerName || '').trim();
    const customerDoc = rawCustName ? await ensureCustomerRecord(rawCustName) : null;

    const newSName = (supplierName !== undefined ? supplierName : oldOrder.supplierName || '').trim();
    const newSKey = newSName ? normalizeKey(newSName) : '';
    const newCPrice = costPrice !== undefined ? Math.max(0, Number(costPrice) || 0) : oldOrder.costPrice;
    const newSPrice = salePrice !== undefined ? Math.max(0, Number(salePrice) || 0) : oldOrder.salePrice;
    const newCPaid = customerPaid !== undefined ? Boolean(customerPaid) : Boolean(oldOrder.customerPaid);
    const newSPaid = supplierPaid !== undefined ? Boolean(supplierPaid) : Boolean(oldOrder.supplierPaid);
    const cleanRecAcc = receivedAccount !== undefined ? String(receivedAccount || '').trim() : String(oldOrder.receivedAccount || '').trim();
    const cleanSupAcc = supplierPaidAccount !== undefined ? String(supplierPaidAccount || '').trim() : String(oldOrder.supplierPaidAccount || '').trim();

    const prevSName = oldOrder.supplierName;
    const prevSKey = oldOrder.supplierKey || (prevSName ? normalizeKey(prevSName) : '');

    // Cập nhật thông tin cơ bản
    oldOrder.customerName = customerDoc ? customerDoc.customerName : rawCustName;
    oldOrder.customerKey = customerDoc ? customerDoc.customerKey : normalizeKey(rawCustName);
    if (customerDoc) oldOrder.customerId = customerDoc._id;
    if (serviceName !== undefined) {
      oldOrder.serviceName = String(serviceName || '').trim();
    }
    oldOrder.costPrice = newCPrice;
    oldOrder.salePrice = newSPrice;
    oldOrder.supplierName = newSName;
    oldOrder.supplierKey = newSKey;
    if (date) oldOrder.date = date;
    if (note !== undefined) oldOrder.note = (note || '').trim();

    await applyOrderCustomerPaymentState(oldOrder, {
      customerPaid: newCPaid,
      receivedAccount: cleanRecAcc,
      syncToAccount: newCPaid ? (syncCustomerAccount !== false && Boolean(cleanRecAcc)) : true,
      dateStr: oldOrder.date
    });

    await applyOrderSupplierPaymentState(oldOrder, {
      supplierPaid: newSPaid,
      supplierPaidAccount: cleanSupAcc,
      syncToAccount: newSPaid ? (syncSupplierAccount !== false && Boolean(cleanSupAcc)) : true,
      dateStr: oldOrder.date
    });

    await oldOrder.save();

    if (prevSKey && prevSKey !== newSKey) {
      await reconcileSupplierDebtFromOrders(prevSName, prevSKey, { allowZeroWhenNoOrders: true });
    }
    if (newSKey) {
      await reconcileSupplierDebtFromOrders(newSName, newSKey);
    }

    res.json({ success: true, order: oldOrder, customer: customerDoc, message: 'Đã cập nhật đơn hàng thành công' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Chuyển đổi trạng thái: Khách đã trả / Chưa trả (kèm chọn tài khoản ngân hàng cộng tiền)
app.patch('/api/service-orders/:id/toggle-customer-paid', authenticateToken, requireAnyPermission('manageDebts', 'manageTransactions'), async (req, res) => {
  try {
    const order = await ServiceOrder.findById(req.params.id);
    if (!order) return res.status(404).json({ success: false, message: 'Không tìm thấy đơn hàng' });

    const { accountName, syncToAccount, date, customerPaid } = req.body || {};
    const nextCustomerPaid = customerPaid !== undefined ? Boolean(customerPaid) : !order.customerPaid;

    await applyOrderCustomerPaymentState(order, {
      customerPaid: nextCustomerPaid,
      receivedAccount: accountName || order.receivedAccount || 'Vietcombank',
      syncToAccount: syncToAccount !== false,
      dateStr: date || new Date().toISOString().slice(0, 10)
    });

    await order.save();
    res.json({
      success: true,
      order,
      message: order.customerPaid
        ? `✓ Đã thu ${order.salePrice.toLocaleString('vi-VN')}đ từ ${order.customerName} vào ${order.receivedAccount}!`
        : `↩️ Đã chuyển đơn của ${order.customerName} sang Chưa thu tiền!`
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Chuyển đổi trạng thái: Đã trả vốn NCC / Nợ NCC (kèm chọn tài khoản ngân hàng trừ tiền)
app.patch('/api/service-orders/:id/toggle-supplier-paid', authenticateToken, requireAnyPermission('manageDebts', 'manageTransactions'), async (req, res) => {
  try {
    const order = await ServiceOrder.findById(req.params.id);
    if (!order) return res.status(404).json({ success: false, message: 'Không tìm thấy đơn hàng' });

    const { accountName, syncToAccount, date, supplierPaid } = req.body || {};
    const wasSupplierPaid = Boolean(order.supplierPaid);
    const nextSupplierPaid = supplierPaid !== undefined ? Boolean(supplierPaid) : !wasSupplierPaid;
    const sKey = order.supplierKey || (order.supplierName ? normalizeKey(order.supplierName) : '');

    await applyOrderSupplierPaymentState(order, {
      supplierPaid: nextSupplierPaid,
      supplierPaidAccount: accountName || order.supplierPaidAccount || order.receivedAccount || 'Vietcombank',
      syncToAccount: syncToAccount !== false,
      dateStr: date || new Date().toISOString().slice(0, 10)
    });

    await order.save();

    if (sKey) {
      await reconcileSupplierDebtFromOrders(order.supplierName, sKey);
    }

    res.json({
      success: true,
      order,
      message: order.supplierPaid
        ? `✓ Đã trả vốn ${order.costPrice.toLocaleString('vi-VN')}đ cho ${order.supplierName || 'NCC'} từ ${order.supplierPaidAccount}!`
        : `↩️ Đã chuyển đơn của ${order.customerName} sang Chưa trả vốn NCC!`
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Chuyển trạng thái hàng loạt cho nhiều đơn hàng cùng lúc (Thu khách / Trả vốn NCC / Hoàn tác)
app.post('/api/service-orders/batch-settle', authenticateToken, requireAnyPermission('manageDebts', 'manageTransactions'), async (req, res) => {
  try {
    const {
      orderIds,
      action, // 'customer_paid' | 'customer_unpaid' | 'supplier_paid' | 'supplier_unpaid' | 'both_paid'
      accountName,
      supplierAccountName,
      syncToAccount,
      date
    } = req.body;

    if (!Array.isArray(orderIds) || orderIds.length === 0) {
      return res.status(400).json({ success: false, message: 'Vui lòng chọn ít nhất 1 đơn hàng để thực hiện' });
    }

    const targetAcc = (accountName || 'Vietcombank').trim();
    const targetSupAcc = (supplierAccountName || accountName || 'Vietcombank').trim();
    const shouldSync = syncToAccount !== false;
    const txDate = date || new Date().toISOString().slice(0, 10);

    const orders = await ServiceOrder.find({ _id: { $in: orderIds } });
    let customerCount = 0;
    let supplierCount = 0;
    let totalCustomerAmt = 0;
    let totalSupplierAmt = 0;
    const affectedSuppliers = new Map();

    for (const order of orders) {
      let modified = false;
      const sKey = order.supplierKey || (order.supplierName ? normalizeKey(order.supplierName) : '');

      if (action === 'customer_paid' || action === 'both_paid') {
        if (!order.customerPaid) {
          await applyOrderCustomerPaymentState(order, {
            customerPaid: true,
            receivedAccount: targetAcc,
            syncToAccount: shouldSync,
            dateStr: txDate
          });
          customerCount++;
          totalCustomerAmt += (order.salePrice || 0);
          modified = true;
        }
      } else if (action === 'customer_unpaid') {
        if (order.customerPaid) {
          await applyOrderCustomerPaymentState(order, {
            customerPaid: false,
            syncToAccount: shouldSync,
            dateStr: txDate
          });
          customerCount++;
          totalCustomerAmt += (order.salePrice || 0);
          modified = true;
        }
      }

      if (action === 'supplier_paid' || action === 'both_paid') {
        if (!order.supplierPaid && (order.costPrice || 0) > 0) {
          await applyOrderSupplierPaymentState(order, {
            supplierPaid: true,
            supplierPaidAccount: targetSupAcc,
            syncToAccount: shouldSync,
            dateStr: txDate
          });
          if (sKey) affectedSuppliers.set(sKey, order.supplierName);
          supplierCount++;
          totalSupplierAmt += (order.costPrice || 0);
          modified = true;
        }
      } else if (action === 'supplier_unpaid') {
        if (order.supplierPaid) {
          await applyOrderSupplierPaymentState(order, {
            supplierPaid: false,
            syncToAccount: shouldSync,
            dateStr: txDate
          });
          if (sKey) affectedSuppliers.set(sKey, order.supplierName);
          supplierCount++;
          totalSupplierAmt += (order.costPrice || 0);
          modified = true;
        }
      }

      if (modified) {
        await order.save();
      }
    }

    for (const [sKey, sName] of affectedSuppliers.entries()) {
      await reconcileSupplierDebtFromOrders(sName, sKey);
    }

    let msg = '✓ Đã cập nhật trạng thái đơn hàng thành công!';
    if (action === 'customer_paid') {
      msg = `✓ Đã thu khách ${customerCount} đơn (+${totalCustomerAmt.toLocaleString('vi-VN')}đ vào ${targetAcc})!`;
    } else if (action === 'supplier_paid') {
      msg = `✓ Đã trả vốn NCC ${supplierCount} đơn (-${totalSupplierAmt.toLocaleString('vi-VN')}đ từ ${targetSupAcc})!`;
    } else if (action === 'both_paid') {
      msg = `✓ Đã tất toán xong (Thu khách ${customerCount} đơn, Trả vốn ${supplierCount} đơn)!`;
    } else if (action === 'customer_unpaid') {
      msg = `↩️ Đã hoàn tác ${customerCount} đơn về Chưa thu tiền khách!`;
    } else if (action === 'supplier_unpaid') {
      msg = `↩️ Đã hoàn tác ${supplierCount} đơn về Chưa trả vốn NCC!`;
    }

    res.json({
      success: true,
      customerCount,
      supplierCount,
      totalCustomerAmt,
      totalSupplierAmt,
      message: msg
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.delete('/api/service-orders/:id', authenticateToken, requireAnyPermission('manageDebts', 'manageTransactions'), async (req, res) => {
  try {
    const order = await ServiceOrder.findById(req.params.id);
    if (!order) return res.status(404).json({ success: false, message: 'Không tìm thấy' });

    const sName = order.supplierName;
    const sKey = order.supplierKey || (sName ? normalizeKey(sName) : '');

    // Nếu đơn này đã từng cộng/trừ thực tế vào số dư ngân hàng, hoàn tác số dư & xóa giao dịch liên kết
    if (order.customerPaid && order.customerAccountSynced) {
      await applyOrderCustomerPaymentState(order, { customerPaid: false, syncToAccount: true });
    }
    if (order.supplierPaid && order.supplierAccountSynced) {
      await applyOrderSupplierPaymentState(order, { supplierPaid: false, syncToAccount: true });
    }

    await ServiceOrder.findByIdAndDelete(req.params.id);

    if (sKey) {
      await reconcileSupplierDebtFromOrders(sName, sKey, { allowZeroWhenNoOrders: true });
    }

    res.json({ success: true, message: 'Đã xóa đơn hàng thành công' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Helper chuẩn hóa & kiểm toán chia tiền hóa đơn:
// 1) Hợp nhất mọi split gắn tên Chủ sổ (VD: "Thuý (tôi)") vào 1 bản thể duy nhất (myShare / Tôi) -> chống chia trùng 2 suất
// 2) Đảm bảo phương trình bảo toàn: myShare + sum(otherSplits) === totalBill (không lệch dù 1 đồng)
async function normalizeAndValidateDiningBillSplits(rawSplits, rawMyShare, numTotal, targetCat) {
  if (!Number.isFinite(numTotal) || numTotal <= 0) {
    const err = new Error('Tổng hóa đơn phải lớn hơn 0đ');
    err.statusCode = 400;
    throw err;
  }

  const groupMembers = await DiningMember.find({ group: targetCat }).lean();
  const memberById = new Map();
  const memberByKey = new Map();
  groupMembers.forEach(m => {
    memberById.set(String(m._id), m);
    getMemberLookupKeys(targetCat, m.personKey, m.name).forEach(k => memberByKey.set(k, m));
  });

  const inputSplits = Array.isArray(rawSplits) ? rawSplits : [];
  let normalizedMyShare = Math.max(0, Number(rawMyShare) || 0);
  const otherSplits = [];

  for (const rawSp of inputSplits) {
    const sp = (rawSp && typeof rawSp.toObject === 'function') ? rawSp.toObject() : { ...rawSp };
    const amt = Math.max(0, Number(sp.amount) || 0);
    if (sp.isMe || normalizeKey(sp.personName) === 'toi') {
      continue;
    }

    let matchedMember = null;
    if (sp.memberId && memberById.has(String(sp.memberId))) {
      matchedMember = memberById.get(String(sp.memberId));
    } else if (sp.personName || sp.personKey) {
      const spKeys = getMemberLookupKeys(targetCat, sp.personKey, sp.personName);
      for (const k of spKeys) {
        if (memberByKey.has(k)) {
          matchedMember = memberByKey.get(k);
          break;
        }
      }
    }

    if (matchedMember && !sp.memberId) {
      sp.memberId = matchedMember._id;
    }

    const spIsOwner = (matchedMember && isOwnerIdentity(matchedMember.name, matchedMember.personKey, Boolean(matchedMember.isOwner)))
      || isOwnerIdentity(sp.personName, sp.personKey, false);

    if (spIsOwner) {
      // Hợp nhất vào phần Chủ sổ để không bao giờ tạo nợ ảo hay trùng suất
      normalizedMyShare = safeMath.add(normalizedMyShare, amt);
      continue;
    }

    otherSplits.push({
      ...sp,
      amount: amt,
      isMe: false,
      group: targetCat
    });
  }

  const formattedSplits = [];
  if (normalizedMyShare > 0) {
    formattedSplits.push({
      personKey: 'toi',
      personName: 'Tôi',
      amount: normalizedMyShare,
      paid: true,
      isMe: true,
      group: targetCat
    });
  }
  formattedSplits.push(...otherSplits);

  if (formattedSplits.length > 0) {
    const othersSum = otherSplits.reduce((s, sp) => safeMath.add(s, sp.amount), 0);
    const totalAllocated = safeMath.add(normalizedMyShare, othersSum);
    if (Math.abs(totalAllocated - numTotal) > 1) {
      const err = new Error(
        `Tổng tiền chia (${Math.round(totalAllocated).toLocaleString('vi-VN')}đ) không khớp Tổng hóa đơn (${Math.round(numTotal).toLocaleString('vi-VN')}đ). Vui lòng kiểm tra lại số tiền chia!`
      );
      err.statusCode = 400;
      throw err;
    }
  }

  return {
    normalizedMyShare,
    formattedSplits
  };
}

// ==================== 6. BỮA ĂN NHÓM & QUỸ GIA ĐÌNH CRUD ====================
app.post('/api/dining/bill', authenticateToken, async (req, res) => {
  try {
    const {
      date,
      mealTitle,
      category,
      totalBill,
      myShare,
      splitMode,
      splits,
      paidAccount,
      deductFromAccount,
      deductWeeklyLimit,
      notes
    } = req.body;

    const targetCat = category === 'family' ? 'family' : 'work';
    const requiredPerm = targetCat === 'family' ? 'manageDiningFamily' : 'manageDiningWork';
    if (!req.user.isAdmin && !(req.user.permissions && req.user.permissions[requiredPerm])) {
      return res.status(403).json({ success: false, message: `Bạn không có quyền quản lý ${targetCat === 'family' ? 'Quỹ Gia Đình' : 'Quỹ Ăn Nhóm'}` });
    }

    const numTotal = Number(totalBill) || 0;
    const shouldDeduct = deductFromAccount !== false;

    const { normalizedMyShare, formattedSplits } = await normalizeAndValidateDiningBillSplits(
      splits,
      myShare,
      numTotal,
      targetCat
    );

    const bill = await DiningLedger.create({
      date: date || new Date().toISOString().slice(0, 10),
      mealTitle: mealTitle || 'Bữa ăn nhóm',
      category: targetCat,
      totalBill: numTotal,
      myShare: normalizedMyShare,
      splitMode: splitMode || 'equal',
      splits: formattedSplits,
      paidAccount: paidAccount || 'Vietcombank',
      deductFromAccount: shouldDeduct,
      deductWeeklyLimit: deductWeeklyLimit !== false,
      notes: notes || ''
    });

    // Trừ số tiền vào ngân hàng thời gian thực nếu được bật (Atomic $inc)
    if (shouldDeduct && bill.paidAccount && numTotal > 0) {
      await adjustAccountBalance(bill.paidAccount, -numTotal);
    }

    res.json({ success: true, bill });
  } catch (err) {
    res.status(err.statusCode || 400).json({ success: false, error: err.message, message: err.message });
  }
});

app.put('/api/dining/bill/:id', authenticateToken, async (req, res) => {
  try {
    const oldBill = await DiningLedger.findById(req.params.id);
    if (!oldBill) return res.status(404).json({ success: false, message: 'Không tìm thấy hóa đơn' });

    const targetCat = (req.body.category || oldBill.category) === 'family' ? 'family' : 'work';
    const requiredPerm = targetCat === 'family' ? 'manageDiningFamily' : 'manageDiningWork';
    if (!req.user.isAdmin && !(req.user.permissions && req.user.permissions[requiredPerm])) {
      return res.status(403).json({ success: false, message: `Bạn không có quyền quản lý ${targetCat === 'family' ? 'Quỹ Gia Đình' : 'Quỹ Ăn Nhóm'}` });
    }

    const {
      date,
      mealTitle,
      category,
      totalBill,
      myShare,
      splitMode,
      splits,
      paidAccount,
      deductFromAccount,
      deductWeeklyLimit,
      notes
    } = req.body;

    const numTotal = Number(totalBill) || 0;
    const shouldDeduct = deductFromAccount !== false;

    // Kiểm tra và chuẩn hóa chia tiền TRƯỚC khi hoàn tác số dư ngân hàng cũ (tránh lệch số dư nếu dữ liệu lỗi)
    const { normalizedMyShare, formattedSplits } = await normalizeAndValidateDiningBillSplits(
      Array.isArray(splits) ? splits : (oldBill.splits || []),
      myShare,
      numTotal,
      targetCat
    );

    // Hoàn tác số tiền cũ
    if (oldBill.deductFromAccount && oldBill.paidAccount && oldBill.totalBill > 0) {
      await adjustAccountBalance(oldBill.paidAccount, oldBill.totalBill);
    }

    oldBill.date = date || oldBill.date;
    oldBill.mealTitle = mealTitle || oldBill.mealTitle;
    oldBill.category = category === 'family' ? 'family' : 'work';
    oldBill.totalBill = numTotal;
    oldBill.myShare = normalizedMyShare;
    oldBill.splitMode = splitMode || oldBill.splitMode;
    oldBill.splits = formattedSplits;
    oldBill.paidAccount = paidAccount || oldBill.paidAccount;
    oldBill.deductFromAccount = shouldDeduct;
    oldBill.deductWeeklyLimit = deductWeeklyLimit !== false;
    oldBill.notes = notes !== undefined ? notes : oldBill.notes;

    await oldBill.save();

    // Áp dụng số tiền mới
    if (shouldDeduct && oldBill.paidAccount && numTotal > 0) {
      await adjustAccountBalance(oldBill.paidAccount, -numTotal);
    }

    res.json({ success: true, bill: oldBill });
  } catch (err) {
    res.status(err.statusCode || 400).json({ success: false, error: err.message, message: err.message });
  }
});

app.delete('/api/dining/bill/:id', authenticateToken, async (req, res) => {
  try {
    const bill = await DiningLedger.findById(req.params.id);
    if (!bill) return res.status(404).json({ success: false, message: 'Không tìm thấy bữa ăn' });

    const requiredPerm = bill.category === 'family' ? 'manageDiningFamily' : 'manageDiningWork';
    if (!req.user.isAdmin && !(req.user.permissions && req.user.permissions[requiredPerm])) {
      return res.status(403).json({ success: false, message: `Bạn không có quyền quản lý ${bill.category === 'family' ? 'Quỹ Gia Đình' : 'Quỹ Ăn Nhóm'}` });
    }

    // Hoàn lại tiền ngân hàng nếu đã trừ
    if (bill.deductFromAccount && bill.paidAccount && bill.totalBill > 0) {
      await adjustAccountBalance(bill.paidAccount, bill.totalBill);
    }

    await bill.deleteOne();
    res.json({ success: true, message: 'Đã xóa bữa ăn và hoàn lại tiền ngân hàng' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ==================== 7. NẠP / TRẢ TIỀN ĂN (SETTLEMENTS CRUD) ====================
app.post('/api/dining/settlement', authenticateToken, async (req, res) => {
  try {
    const { personName, amount, direction, category, note, date, topupKind, accountName, addToAccount } = req.body;
    const targetCat = category === 'family' ? 'family' : 'work';
    const requiredPerm = targetCat === 'family' ? 'manageDiningFamily' : 'manageDiningWork';
    if (!req.user.isAdmin && !(req.user.permissions && req.user.permissions[requiredPerm])) {
      return res.status(403).json({ success: false, message: `Bạn không có quyền quản lý ${targetCat === 'family' ? 'Quỹ Gia Đình' : 'Quỹ Ăn Nhóm'}` });
    }

    const pKey = normalizeKey(personName);
    const numAmount = Number(amount) || 0;
    const shouldAdd = addToAccount !== false;

    // ISSUE 3: Tra cứu memberId chính xác cho thành viên
    let mId = req.body.memberId || null;
    let matchedMemberDoc = null;
    if (mId) {
      matchedMemberDoc = await DiningMember.findById(mId).lean();
    } else if (personName) {
      matchedMemberDoc = await DiningMember.findOne({ group: targetCat, personKey: pKey }).lean();
      if (matchedMemberDoc) mId = matchedMemberDoc._id;
    }

    // Chống thao tác nhầm tự nạp / tự mượn quỹ cho chính Chủ sổ (làm lệch tiền ngân hàng)
    if (isOwnerIdentity(matchedMemberDoc?.name || personName, matchedMemberDoc?.personKey || pKey, Boolean(matchedMemberDoc?.isOwner))) {
      return res.status(400).json({
        success: false,
        message: 'Không thể ghi nạp/mượn quỹ cho chính Chủ sổ (phần chi của bạn đã tự trừ trực tiếp từ tài khoản ngân hàng khi thanh toán hóa đơn).'
      });
    }

    const settlement = await DiningSettlement.create({
      personKey: pKey,
      personName,
      memberId: mId,
      category: targetCat,
      amount: numAmount,
      direction: direction === 'out' ? 'out' : 'in',
      topupKind: topupKind || (direction === 'out' ? 'borrow' : 'prepaid'),
      accountName: accountName || 'Vietcombank',
      addToAccount: shouldAdd,
      note: note || '',
      date: date || new Date().toISOString().slice(0, 10)
    });

    // Cộng hoặc trừ tiền vào ngân hàng thời gian thực (Atomic $inc)
    if (shouldAdd && settlement.accountName && numAmount > 0) {
      const delta = settlement.direction === 'in' ? numAmount : -numAmount;
      await adjustAccountBalance(settlement.accountName, delta);
    }

    res.json({ success: true, settlement });
  } catch (err) {
    res.status(err.statusCode || 400).json({ success: false, error: err.message, message: err.message });
  }
});

app.put('/api/dining/settlement/:id', authenticateToken, async (req, res) => {
  try {
    const oldS = await DiningSettlement.findById(req.params.id);
    if (!oldS) return res.status(404).json({ success: false, message: 'Không tìm thấy giao dịch' });

    const targetCat = (req.body.category || oldS.category) === 'family' ? 'family' : 'work';
    const requiredPerm = targetCat === 'family' ? 'manageDiningFamily' : 'manageDiningWork';
    if (!req.user.isAdmin && !(req.user.permissions && req.user.permissions[requiredPerm])) {
      return res.status(403).json({ success: false, message: `Bạn không có quyền quản lý ${targetCat === 'family' ? 'Quỹ Gia Đình' : 'Quỹ Ăn Nhóm'}` });
    }

    // Hoàn tác tiền cũ (Atomic $inc)
    if (oldS.addToAccount && oldS.accountName && oldS.amount > 0) {
      const revertDelta = oldS.direction === 'in' ? -oldS.amount : oldS.amount;
      await adjustAccountBalance(oldS.accountName, revertDelta);
    }

    const { personName, amount, direction, category, note, date, topupKind, accountName, addToAccount, memberId } = req.body;
    const pKey = normalizeKey(personName);
    const numAmount = Number(amount) || 0;
    const shouldAdd = addToAccount !== false;

    // ISSUE 3: Tra cứu memberId
    let finalMemberId = memberId || oldS.memberId || null;
    if (!finalMemberId && personName) {
      const m = await DiningMember.findOne({ group: targetCat, personKey: pKey }).lean();
      if (m) finalMemberId = m._id;
    }

    oldS.personKey = pKey || oldS.personKey;
    oldS.personName = personName || oldS.personName;
    oldS.memberId = finalMemberId;
    oldS.category = category === 'family' ? 'family' : 'work';
    oldS.amount = numAmount;
    oldS.direction = direction === 'out' ? 'out' : 'in';
    oldS.topupKind = topupKind || oldS.topupKind;
    oldS.accountName = accountName || oldS.accountName;
    oldS.addToAccount = shouldAdd;
    oldS.note = note !== undefined ? note : oldS.note;
    oldS.date = date || oldS.date;

    await oldS.save();

    // Áp dụng tiền mới (Atomic $inc)
    if (shouldAdd && oldS.accountName && numAmount > 0) {
      const delta = oldS.direction === 'in' ? numAmount : -numAmount;
      await adjustAccountBalance(oldS.accountName, delta);
    }

    res.json({ success: true, settlement: oldS });
  } catch (err) {
    res.status(err.statusCode || 400).json({ success: false, error: err.message, message: err.message });
  }
});

app.delete('/api/dining/settlement/:id', authenticateToken, async (req, res) => {
  try {
    const s = await DiningSettlement.findById(req.params.id);
    if (!s) return res.status(404).json({ success: false, message: 'Không tìm thấy giao dịch' });

    const requiredPerm = s.category === 'family' ? 'manageDiningFamily' : 'manageDiningWork';
    if (!req.user.isAdmin && !(req.user.permissions && req.user.permissions[requiredPerm])) {
      return res.status(403).json({ success: false, message: `Bạn không có quyền quản lý ${s.category === 'family' ? 'Quỹ Gia Đình' : 'Quỹ Ăn Nhóm'}` });
    }

    // ISSUE 5: Xóa giao dịch cấn trừ liên quỹ bảo đảm ACID Transaction
    if (s.transferRef) {
      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          const linkedList = await DiningSettlement.find({ transferRef: s.transferRef }).session(session);
          for (const item of linkedList) {
            if (item.addToAccount && item.accountName && item.amount > 0) {
              const revertDelta = item.direction === 'in' ? -item.amount : item.amount;
              await adjustAccountBalance(item.accountName, revertDelta, session);
            }
          }
          await DiningSettlement.deleteMany({ transferRef: s.transferRef }, { session });
        });
      } finally {
        await session.endSession();
      }
      return res.json({ success: true, message: 'Đã hoàn tác và xóa an toàn cả 2 vế giao dịch cấn trừ liên quỹ (ACID Transaction)' });
    }

    // Hoàn tác tiền ngân hàng đơn lẻ (Atomic $inc)
    if (s.addToAccount && s.accountName && s.amount > 0) {
      const revertDelta = s.direction === 'in' ? -s.amount : s.amount;
      await adjustAccountBalance(s.accountName, revertDelta);
    }

    await s.deleteOne();
    res.json({ success: true, message: 'Đã xóa giao dịch nạp / mượn và cập nhật lại số dư' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ==================== CẤN TRỪ SỐ DƯ LIÊN QUỸ (KHÔNG CẦN CHUYỂN KHOẢN) ====================
// ISSUE 5: Dual-fund Reconciliation with MongoDB ACID Transactions
app.post('/api/dining/transfer-balance', authenticateToken, async (req, res) => {
  try {
    if (!req.user.isAdmin && !(req.user.permissions && (req.user.permissions.manageDiningWork || req.user.permissions.manageDiningFamily))) {
      return res.status(403).json({ success: false, message: 'Bạn không có quyền thực hiện cấn trừ số dư liên quỹ' });
    }
    const { personName, fromCategory, toCategory, amount, date, note } = req.body;
    if (!personName || !personName.trim()) {
      return res.status(400).json({ success: false, message: 'Vui lòng chọn thành viên cần cấn trừ số dư' });
    }
    const numAmount = Number(amount);
    if (!numAmount || numAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Số tiền chuyển phải lớn hơn 0đ' });
    }
    if (!['work', 'family'].includes(fromCategory) || !['work', 'family'].includes(toCategory)) {
      return res.status(400).json({ success: false, message: 'Danh mục quỹ không hợp lệ' });
    }
    if (fromCategory === toCategory) {
      return res.status(400).json({ success: false, message: 'Quỹ nguồn và quỹ đích phải khác nhau' });
    }

    const pKey = normalizeKey(personName);
    const sourceName = fromCategory === 'family' ? 'Quỹ Gia Đình' : 'Quỹ Ăn Nhóm';
    const targetName = toCategory === 'family' ? 'Quỹ Gia Đình' : 'Quỹ Ăn Nhóm';
    const transferDate = date || new Date().toISOString().slice(0, 10);
    const transferRef = `transfer_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;

    const session = await mongoose.startSession();
    let debit, credit;

    try {
      await session.withTransaction(async () => {
        // ISSUE 3: Tra cứu memberId cho từng nhóm
        let mIdFrom = null;
        let mIdTo = null;

        const mFrom = await DiningMember.findOne({ group: fromCategory, personKey: pKey }).session(session).lean();
        if (mFrom) mIdFrom = mFrom._id;

        const mTo = await DiningMember.findOne({ group: toCategory, personKey: pKey }).session(session).lean();
        if (mTo) mIdTo = mTo._id;

        // 1. Tạo vế xuất từ quỹ nguồn (direction: 'out')
        const [d] = await DiningSettlement.create([
          {
            monthKey: transferDate.slice(0, 7),
            personKey: pKey,
            personName: personName.trim(),
            memberId: mIdFrom,
            category: fromCategory,
            amount: numAmount,
            direction: 'out',
            topupKind: 'transfer_out',
            accountName: 'Nội bộ (Cấn trừ 2 sổ)',
            addToAccount: false,
            transferRef,
            note: note && note.trim()
              ? `${note.trim()} (Chuyển sang ${targetName})`
              : `Cấn trừ chuyển ${numAmount.toLocaleString('vi-VN')}đ sang ${targetName}`,
            date: transferDate
          }
        ], { session });

        // 2. Tạo vế nhập vào quỹ đích (direction: 'in')
        const [c] = await DiningSettlement.create([
          {
            monthKey: transferDate.slice(0, 7),
            personKey: pKey,
            personName: personName.trim(),
            memberId: mIdTo,
            category: toCategory,
            amount: numAmount,
            direction: 'in',
            topupKind: 'transfer_in',
            accountName: 'Nội bộ (Cấn trừ 2 sổ)',
            addToAccount: false,
            transferRef,
            note: note && note.trim()
              ? `${note.trim()} (Nhận từ ${sourceName})`
              : `Nhận cấn trừ ${numAmount.toLocaleString('vi-VN')}đ từ ${sourceName}`,
            date: transferDate
          }
        ], { session });

        debit = d;
        credit = c;
      });
    } finally {
      await session.endSession();
    }

    res.json({
      success: true,
      message: `Đã cấn trừ chuyển thành công ${numAmount.toLocaleString('vi-VN')}đ từ ${sourceName} sang ${targetName} cho ${personName.trim()} (ACID Transaction)`,
      debit,
      credit
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ==================== 8. THÀNH VIÊN SỔ ĂN & GIA ĐÌNH ====================
app.post('/api/dining/member', authenticateToken, async (req, res) => {
  try {
    const { name, openingBalance, group, phone, note, isBadDebt } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ success: false, message: 'Thiếu tên người' });
    const targetGroup = group === 'family' ? 'family' : 'work';
    const reqPerm = targetGroup === 'family' ? 'manageDiningFamily' : 'manageDiningWork';
    if (!req.user.isAdmin && !(req.user.permissions && req.user.permissions[reqPerm])) {
      return res.status(403).json({ success: false, message: `Bạn không có quyền quản lý ${targetGroup === 'family' ? 'Quỹ Gia Đình' : 'Quỹ Ăn Nhóm'}` });
    }
    const pKey = normalizeKey(name);
    const existing = await DiningMember.findOne({ group: targetGroup, personKey: pKey });
    if (existing) {
      return res.status(400).json({ success: false, message: `Người này đã có trong danh sách ${targetGroup === 'family' ? 'Quỹ Gia Đình' : 'Quỹ Ăn Nhóm'}` });
    }
    const member = await DiningMember.create({
      personKey: pKey,
      name: name.trim(),
      group: targetGroup,
      openingBalance: Number(openingBalance) || 0,
      isBadDebt: Boolean(isBadDebt),
      phone: phone || '',
      note: note || ''
    });
    res.json({ success: true, member });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.put('/api/dining/member/:id', authenticateToken, async (req, res) => {
  try {
    const { name, openingBalance, group, phone, note, isBadDebt } = req.body;
    const member = await DiningMember.findById(req.params.id);
    if (!member) return res.status(404).json({ success: false, message: 'Không tìm thấy người này' });

    const targetGroup = group !== undefined ? (group === 'family' ? 'family' : 'work') : member.group;
    const reqPerm = targetGroup === 'family' ? 'manageDiningFamily' : 'manageDiningWork';
    if (!req.user.isAdmin && !(req.user.permissions && req.user.permissions[reqPerm])) {
      return res.status(403).json({ success: false, message: `Bạn không có quyền quản lý ${targetGroup === 'family' ? 'Quỹ Gia Đình' : 'Quỹ Ăn Nhóm'}` });
    }

    const targetName = name && name.trim() ? name.trim() : member.name;
    const targetKey = normalizeKey(targetName);

    // Kiểm tra trùng tên chỉ trong cùng nhóm mục tiêu
    const conflict = await DiningMember.findOne({
      _id: { $ne: member._id },
      group: targetGroup,
      personKey: targetKey
    });
    if (conflict) {
      return res.status(400).json({ success: false, message: `Tên này đã tồn tại trong ${targetGroup === 'family' ? 'Quỹ Gia Đình' : 'Quỹ Ăn Nhóm'}` });
    }

    member.name = targetName;
    member.personKey = targetKey;
    member.group = targetGroup;
    if (openingBalance !== undefined) member.openingBalance = Number(openingBalance) || 0;
    if (isBadDebt !== undefined) member.isBadDebt = Boolean(isBadDebt);
    if (phone !== undefined) member.phone = phone;
    if (note !== undefined) member.note = note;

    await member.save();
    res.json({ success: true, member });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Endpoint nhanh để đánh dấu / bỏ đánh dấu nợ dài hạn, khó đòi
app.patch('/api/dining/member/:id/toggle-bad-debt', authenticateToken, async (req, res) => {
  try {
    const member = await DiningMember.findById(req.params.id);
    if (!member) return res.status(404).json({ success: false, message: 'Không tìm thấy thành viên' });

    const reqPerm = member.group === 'family' ? 'manageDiningFamily' : 'manageDiningWork';
    if (!req.user.isAdmin && !(req.user.permissions && req.user.permissions[reqPerm])) {
      return res.status(403).json({ success: false, message: 'Bạn không có quyền quản lý thành viên này' });
    }

    member.isBadDebt = !member.isBadDebt;
    await member.save();

    res.json({
      success: true,
      member,
      isBadDebt: member.isBadDebt,
      message: member.isBadDebt
        ? `Đã đánh dấu "${member.name}" là nợ dài hạn/khó đòi (loại trừ khỏi dòng tiền ngắn hạn 7/30 ngày)`
        : `Đã bỏ đánh dấu nợ khó đòi cho "${member.name}" (thu hồi vào dòng tiền ngắn hạn)`
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.delete('/api/dining/member/:id', authenticateToken, async (req, res) => {
  try {
    const member = await DiningMember.findById(req.params.id);
    if (!member) return res.status(404).json({ success: false, message: 'Không tìm thấy thành viên' });

    const reqPerm = member.group === 'family' ? 'manageDiningFamily' : 'manageDiningWork';
    if (!req.user.isAdmin && !(req.user.permissions && req.user.permissions[reqPerm])) {
      return res.status(403).json({ success: false, message: `Bạn không có quyền quản lý ${member.group === 'family' ? 'Quỹ Gia Đình' : 'Quỹ Ăn Nhóm'}` });
    }

    await member.deleteOne();
    res.json({ success: true, message: 'Đã xóa thành viên' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ==================== 8.2. YÊU CẦU CHỈNH SỬA SỔ QUỸ (CORRECTION REQUESTS) ====================
// Lấy danh sách yêu cầu chỉnh sửa (Dành cho Quản Lý & Khách xem yêu cầu của mình)
app.get('/api/dining/requests', authenticateToken, async (req, res) => {
  try {
    const isManager = req.user.isAdmin || (req.user.permissions && (req.user.permissions.manageDiningWork || req.user.permissions.manageDiningFamily));
    let query = {};
    if (!isManager) {
      // Khách/thành viên chỉ thấy yêu cầu của chính họ
      query = { creatorId: req.user._id };
    }
    const requests = await CorrectionRequest.find(query).sort({ status: -1, createdAt: -1 }).limit(100);
    const pendingCount = await CorrectionRequest.countDocuments({ status: 'pending' });
    res.json({ success: true, requests, pendingCount, isManager });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Khách hoặc thành viên gửi yêu cầu chỉnh sửa
app.post('/api/dining/requests', authenticateToken, async (req, res) => {
  try {
    const { category, targetType, targetTitle, amount, reason } = req.body;
    if (!reason || !reason.trim()) {
      return res.status(400).json({ success: false, message: 'Vui lòng mô tả chi tiết sai sót hoặc yêu cầu chỉnh sửa' });
    }

    const newRequest = await CorrectionRequest.create({
      creatorId: req.user._id,
      creatorName: req.user.fullName || req.user.username,
      creatorUsername: req.user.username,
      category: category === 'family' ? 'family' : (category === 'general' ? 'general' : 'work'),
      targetType: targetType || 'bill',
      targetTitle: targetTitle ? targetTitle.trim() : '',
      amount: Number(amount) || 0,
      reason: reason.trim(),
      status: 'pending'
    });

    res.json({
      success: true,
      message: 'Yêu cầu chỉnh sửa đã được gửi thành công đến Quản Trị Viên & Người Quản Lý Sổ!',
      request: newRequest
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Quản trị viên / Người quản lý xử lý yêu cầu (Duyệt hoặc Từ chối)
app.patch('/api/dining/requests/:id/status', authenticateToken, async (req, res) => {
  try {
    const canManageWork = req.user.isAdmin || Boolean(req.user.permissions?.manageDiningWork);
    const canManageFamily = req.user.isAdmin || Boolean(req.user.permissions?.manageDiningFamily);
    const isManager = canManageWork || canManageFamily;

    if (!isManager) {
      return res.status(403).json({ success: false, message: 'Chỉ người có quyền chỉnh sửa sổ ăn uống mới được duyệt hoặc từ chối yêu cầu' });
    }

    const { status, adminNote } = req.body;
    if (!['approved', 'rejected', 'pending'].includes(status)) {
      return res.status(400).json({ success: false, message: 'Trạng thái không hợp lệ' });
    }

    const item = await CorrectionRequest.findById(req.params.id);
    if (!item) return res.status(404).json({ success: false, message: 'Không tìm thấy yêu cầu' });

    // Kiểm tra phân quyền chi tiết theo danh mục sổ
    if (!req.user.isAdmin) {
      if (item.category === 'family' && !canManageFamily) {
        return res.status(403).json({ success: false, message: 'Bạn không có quyền quản lý Sổ Gia Đình (Hub 3)' });
      }
      if (item.category === 'work' && !canManageWork) {
        return res.status(403).json({ success: false, message: 'Bạn không có quyền quản lý Sổ Ăn Đồng Nghiệp (Hub 2)' });
      }
    }

    item.status = status;
    if (adminNote !== undefined) item.adminNote = adminNote.trim();
    item.handledBy = req.user.fullName || req.user.username;
    item.handledAt = new Date();
    await item.save();

    res.json({
      success: true,
      message: `Đã cập nhật trạng thái yêu cầu thành [${status === 'approved' ? 'Đã duyệt' : (status === 'rejected' ? 'Từ chối' : 'Chờ xử lý')}]`,
      request: item
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Xóa yêu cầu chỉnh sửa (Dành cho Quản lý hoặc chính người gửi)
app.delete('/api/dining/requests/:id', authenticateToken, async (req, res) => {
  try {
    const isManager = req.user.isAdmin || (req.user.permissions && (req.user.permissions.manageDiningWork || req.user.permissions.manageDiningFamily));
    const item = await CorrectionRequest.findById(req.params.id);
    if (!item) return res.status(404).json({ success: false, message: 'Không tìm thấy yêu cầu' });

    const isOwner = String(item.creatorId) === String(req.user._id);
    if (!isManager && !isOwner) {
      return res.status(403).json({ success: false, message: 'Bạn không có quyền xóa yêu cầu này' });
    }

    await item.deleteOne();
    res.json({ success: true, message: 'Đã xóa yêu cầu chỉnh sửa' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ==================== 8.5. SỔ CHI TIÊU CÁ NHÂN & TIẾT KIỆM (HUB 4 CRUD) ====================
async function setFixedBillMonthStatus(item, monthKey, { status, paidAccount, deductFromAccount = true, paidDate, amount } = {}) {
  const targetMonth = (monthKey && /^\d{4}-\d{2}$/.test(monthKey)) ? monthKey : getVietnamMonthKey();
  if (!Array.isArray(item.monthlyHistory)) {
    item.monthlyHistory = [];
  }

  let entry = item.monthlyHistory.find(h => h.monthKey === targetMonth);
  // Chỉ tự động phục hồi monthlyHistory từ bản ghi cũ đã lưu trong DB (!item.isNew) khi monthlyHistory trống
  if (!entry && !item.isNew && item.status === 'paid' && item.monthlyHistory.length === 0) {
    const legacyMk = (item.paidDate && item.paidDate.length >= 7) ? item.paidDate.slice(0, 7) : getVietnamMonthKey();
    item.monthlyHistory.push({
      monthKey: legacyMk,
      status: 'paid',
      amount: Number(item.amount) || 0,
      paidDate: item.paidDate || `${legacyMk}-01`,
      paidAccount: item.paidAccount || 'Vietcombank',
      deductFromAccount: item.deductFromAccount !== false,
      accountSynced: Boolean(item.accountSynced)
    });
    entry = item.monthlyHistory.find(h => h.monthKey === targetMonth);
  }

  // CHỈ hoàn tác số dư cũ nếu kỳ tháng này trước đó ĐÃ THỰC SỰ trừ tiền ngân hàng (entry.accountSynced === true)
  const wasDeducted = Boolean(
    entry &&
    entry.status === 'paid' &&
    entry.accountSynced === true &&
    entry.paidAccount &&
    Number(entry.amount || item.amount) > 0
  );

  if (wasDeducted) {
    await adjustAccountBalance(entry.paidAccount, Number(entry.amount || item.amount));
  }

  const nextStatus = status || (entry ? entry.status : 'pending');
  const nextAcc = (paidAccount || entry?.paidAccount || item.paidAccount || 'Vietcombank').trim();
  const nextAmt = Number(amount !== undefined ? amount : (entry?.amount || item.amount)) || 0;
  const nextDeduct = deductFromAccount !== undefined ? Boolean(deductFromAccount) : (entry ? entry.deductFromAccount !== false : true);
  const nextDate = nextStatus === 'paid'
    ? (paidDate || entry?.paidDate || new Date().toISOString().slice(0, 10))
    : '';

  let nextSynced = false;
  if (nextStatus === 'paid' && nextDeduct && nextAcc && nextAmt > 0) {
    await adjustAccountBalance(nextAcc, -nextAmt);
    nextSynced = true;
  }

  if (entry) {
    entry.status = nextStatus;
    entry.amount = nextAmt;
    entry.paidAccount = nextAcc;
    entry.deductFromAccount = nextDeduct;
    entry.paidDate = nextDate;
    entry.accountSynced = nextSynced;
  } else {
    item.monthlyHistory.push({
      monthKey: targetMonth,
      status: nextStatus,
      amount: nextAmt,
      paidAccount: nextAcc,
      deductFromAccount: nextDeduct,
      paidDate: nextDate,
      accountSynced: nextSynced
    });
  }

  item.paidAccount = nextAcc;
  // Đồng bộ trường cấp cao nhất (status, paidDate, accountSynced) với tháng hiện tại hoặc kỳ vừa thao tác
  const curMonth = getVietnamMonthKey();
  const curEntry = item.monthlyHistory.find(h => h.monthKey === curMonth) || item.monthlyHistory.find(h => h.monthKey === targetMonth);
  if (curEntry) {
    item.status = curEntry.status;
    item.paidDate = curEntry.paidDate || '';
    item.deductFromAccount = curEntry.deductFromAccount !== false;
    item.accountSynced = Boolean(curEntry.accountSynced);
  }
}

async function syncPersonalExpenseAccountBalance(item, prevState = null) {
  const wasDeducted = Boolean(
    prevState &&
    prevState.status === 'paid' &&
    (prevState.accountSynced || prevState.deductFromAccount) &&
    prevState.paidAccount &&
    Number(prevState.amount) > 0
  );

  const shouldDeduct = Boolean(
    item.status === 'paid' &&
    item.deductFromAccount !== false &&
    item.paidAccount &&
    Number(item.amount) > 0
  );

  if (wasDeducted) {
    await adjustAccountBalance(prevState.paidAccount, Number(prevState.amount));
  }

  if (shouldDeduct) {
    await adjustAccountBalance(item.paidAccount, -Number(item.amount));
    item.deductFromAccount = true;
    item.accountSynced = true;
    if (!item.paidDate) {
      item.paidDate = new Date().toISOString().slice(0, 10);
    }
  } else {
    item.accountSynced = false;
    if (item.status !== 'paid') {
      item.paidDate = '';
    }
  }
}

app.post('/api/personal/expense', authenticateToken, requirePermission('managePersonalHub'), async (req, res) => {
  try {
    const { title, category, type, amount, cycle, dueDay, status, paidAccount, deductFromAccount, notes, paidDate, monthKey } = req.body;
    if (!title || !title.trim()) return res.status(400).json({ success: false, message: 'Thiếu tên khoản chi / hóa đơn' });
    const numAmount = Number(amount);
    if (!numAmount || numAmount <= 0) return res.status(400).json({ success: false, message: 'Số tiền phải lớn hơn 0đ' });

    const resolvedStatus = status || 'pending';
    const shouldDeduct = deductFromAccount !== undefined ? Boolean(deductFromAccount) : true;
    const resolvedType = type || 'fixed_bill';
    const targetMonth = monthKey || (paidDate && paidDate.length >= 7 ? paidDate.slice(0, 7) : getVietnamMonthKey());

    const item = new PersonalExpense({
      title: title.trim(),
      category: category || 'streaming_tech',
      type: resolvedType,
      amount: numAmount,
      cycle: cycle || 'monthly',
      dueDay: Number(dueDay) || 5,
      status: resolvedType === 'fixed_bill' ? 'pending' : resolvedStatus,
      paidAccount: paidAccount || 'Vietcombank',
      deductFromAccount: shouldDeduct,
      paidDate: (resolvedType !== 'fixed_bill' && resolvedStatus === 'paid') ? (paidDate || new Date().toISOString().slice(0, 10)) : '',
      accountSynced: false,
      notes: notes || '',
      monthlyHistory: []
    });

    if (resolvedType === 'fixed_bill') {
      if (resolvedStatus === 'paid') {
        await setFixedBillMonthStatus(item, targetMonth, {
          status: 'paid',
          paidAccount: item.paidAccount,
          deductFromAccount: shouldDeduct,
          paidDate: paidDate || new Date().toISOString().slice(0, 10),
          amount: numAmount
        });
      }
    } else {
      await syncPersonalExpenseAccountBalance(item, null);
    }
    await item.save();

    res.json({ success: true, item });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.put('/api/personal/expense/:id', authenticateToken, requirePermission('managePersonalHub'), async (req, res) => {
  try {
    const item = await PersonalExpense.findById(req.params.id);
    if (!item) return res.status(404).json({ success: false, message: 'Không tìm thấy khoản chi cá nhân' });

    const prevState = {
      status: item.status,
      amount: item.amount,
      paidAccount: item.paidAccount,
      deductFromAccount: item.deductFromAccount,
      accountSynced: item.accountSynced
    };

    const { title, category, type, amount, cycle, dueDay, status, paidAccount, deductFromAccount, notes, paidDate, monthKey } = req.body;
    if (title !== undefined) item.title = title.trim();
    if (category !== undefined) item.category = category;
    if (type !== undefined) item.type = type;
    if (amount !== undefined) item.amount = Number(amount) || item.amount;
    if (cycle !== undefined) item.cycle = cycle;
    if (dueDay !== undefined) item.dueDay = Number(dueDay) || item.dueDay;
    if (paidAccount !== undefined) item.paidAccount = paidAccount;
    if (notes !== undefined) item.notes = notes;
    if (deductFromAccount !== undefined) item.deductFromAccount = Boolean(deductFromAccount);

    if (item.type === 'fixed_bill') {
      const targetMonth = monthKey || getVietnamMonthKey();
      const currentMonthPaid = isFixedBillPaidInMonth(item, targetMonth);
      const nextStatus = status !== undefined ? status : (currentMonthPaid ? 'paid' : 'pending');
      await setFixedBillMonthStatus(item, targetMonth, {
        status: nextStatus,
        paidAccount: paidAccount || item.paidAccount,
        deductFromAccount: deductFromAccount !== undefined ? Boolean(deductFromAccount) : true,
        paidDate,
        amount: item.amount
      });
    } else {
      if (status !== undefined) {
        item.status = status;
        if (status === 'paid') {
          if (!item.paidDate) item.paidDate = paidDate || new Date().toISOString().slice(0, 10);
          if (deductFromAccount === undefined) item.deductFromAccount = true;
        } else if (status === 'pending') {
          item.paidDate = '';
        }
      }
      await syncPersonalExpenseAccountBalance(item, prevState);
    }

    await item.save();
    res.json({ success: true, item });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.put('/api/personal/expense/:id/toggle', authenticateToken, requirePermission('managePersonalHub'), async (req, res) => {
  try {
    const item = await PersonalExpense.findById(req.params.id);
    if (!item) return res.status(404).json({ success: false, message: 'Không tìm thấy khoản chi' });

    if (item.type === 'fixed_bill') {
      const targetMonth = (req.body && req.body.monthKey) ? req.body.monthKey : getVietnamMonthKey();
      const currentlyPaid = isFixedBillPaidInMonth(item, targetMonth);
      const newStatus = currentlyPaid ? 'pending' : 'paid';
      const chosenAcc = (req.body && req.body.paidAccount) ? req.body.paidAccount : (item.paidAccount || 'Vietcombank');
      const shouldDeduct = req.body?.deductFromAccount !== undefined ? Boolean(req.body.deductFromAccount) : true;

      await setFixedBillMonthStatus(item, targetMonth, {
        status: newStatus,
        paidAccount: chosenAcc,
        deductFromAccount: shouldDeduct,
        paidDate: new Date().toISOString().slice(0, 10),
        amount: item.amount
      });
      await item.save();
      return res.json({ success: true, item, monthKey: targetMonth, status: newStatus });
    }

    const prevState = {
      status: item.status,
      amount: item.amount,
      paidAccount: item.paidAccount,
      deductFromAccount: item.deductFromAccount,
      accountSynced: item.accountSynced
    };

    const newStatus = item.status === 'paid' ? 'pending' : 'paid';
    item.status = newStatus;
    if (req.body && req.body.paidAccount) {
      item.paidAccount = req.body.paidAccount;
    }

    if (newStatus === 'paid') {
      item.paidDate = new Date().toISOString().slice(0, 10);
      item.deductFromAccount = req.body?.deductFromAccount !== undefined ? Boolean(req.body.deductFromAccount) : true;
    } else {
      item.paidDate = '';
    }

    await syncPersonalExpenseAccountBalance(item, prevState);
    await item.save();
    res.json({ success: true, item, status: newStatus });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.delete('/api/personal/expense/:id', authenticateToken, requirePermission('managePersonalHub'), async (req, res) => {
  try {
    const item = await PersonalExpense.findById(req.params.id);
    if (!item) return res.status(404).json({ success: false, message: 'Không tìm thấy khoản chi' });

    if (Array.isArray(item.monthlyHistory) && item.monthlyHistory.length > 0) {
      for (const h of item.monthlyHistory) {
        if (h.status === 'paid' && (h.accountSynced || h.deductFromAccount !== false) && h.paidAccount) {
          await adjustAccountBalance(h.paidAccount, Number(h.amount || item.amount) || 0);
        }
      }
    } else if (item.status === 'paid' && (item.accountSynced || item.deductFromAccount) && item.paidAccount) {
      await adjustAccountBalance(item.paidAccount, Number(item.amount) || 0);
    }
    await item.deleteOne();
    res.json({ success: true, message: 'Đã xóa khoản chi cá nhân' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.post('/api/personal/config', authenticateToken, requirePermission('managePersonalHub'), async (req, res) => {
  try {
    const { hub4MonthlyBudget, savingsRate, weeklyLimit } = req.body;
    const config = await Config.findOneAndUpdate(
      {},
      {
        ...(hub4MonthlyBudget !== undefined && { hub4MonthlyBudget: Number(hub4MonthlyBudget) }),
        ...(savingsRate !== undefined && { savingsRate: Number(savingsRate) }),
        ...(weeklyLimit !== undefined && { weeklyLimit: Number(weeklyLimit) })
      },
      { new: true, upsert: true }
    );
    res.json({ success: true, config });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ==================== 9. CẤU HÌNH HỆ THỐNG & RESET ====================
app.post('/api/config', authenticateToken, requirePermission('manageConfig'), async (req, res) => {
  try {
    const { weeklyLimit, initialCash } = req.body;
    const config = await Config.findOneAndUpdate(
      {},
      {
        ...(weeklyLimit !== undefined && { weeklyLimit: Number(weeklyLimit) }),
        ...(initialCash !== undefined && { initialCash: Number(initialCash) })
      },
      { new: true, upsert: true }
    );
    res.json({ success: true, config });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Fallback: mọi route khác đều phục vụ SPA index.html
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Start Server
const https = require('https');

function startKeepAliveCron() {
  const urls = [
    'https://tracymillence.xyz/api/health',
    process.env.RENDER_EXTERNAL_URL ? `${process.env.RENDER_EXTERNAL_URL.replace(/\/$/, '')}/api/health` : 'https://cfo-flow.onrender.com/api/health'
  ];

  // Ping mỗi 10 phút (600,000 ms) để ngăn Render Free Tier ngủ đông sau 15 phút
  setInterval(() => {
    urls.forEach(url => {
      try {
        const req = https.get(url, { timeout: 10000 }, (res) => {
          res.resume(); // Tiêu thụ dữ liệu để giải phóng bộ nhớ
        });
        req.on('error', () => {});
        req.on('timeout', () => req.destroy());
      } catch (_) {}
    });
  }, 10 * 60 * 1000);
}

app.listen(PORT, async () => {
  console.log(`===============================================`);
  console.log(`🚀 CFO Flow Server running on http://localhost:${PORT}`);
  console.log(`===============================================`);
  await ensureMongoConnected();
  startKeepAliveCron();
});
