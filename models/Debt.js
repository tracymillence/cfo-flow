const mongoose = require('mongoose');

const partialDebtPaymentSchema = new mongoose.Schema({
  date: { type: String, default: '' },
  amount: { type: Number, required: true, min: 0 },
  accountName: { type: String, default: 'Vietcombank' },
  accountSynced: { type: Boolean, default: false },
  transactionId: { type: mongoose.Schema.Types.ObjectId, ref: 'Transaction', default: null },
  note: { type: String, default: '' }
}, { _id: true });

const debtSchema = new mongoose.Schema({
  type: { 
    type: String, 
    enum: ['payable', 'receivable'], // 'payable': Tôi nợ họ, 'receivable': Họ nợ tôi
    required: true 
  },
  termType: {
    type: String,
    enum: ['timed', 'open_ended'], // 'timed': Có thời hạn (lên Timeline), 'open_ended': Không thời hạn (chỉ theo dõi)
    default: 'timed',
    index: true
  },
  personName: { type: String, required: true, trim: true },
  amount: { type: Number, required: true, min: 0 },
  paidAmount: { type: Number, default: 0, min: 0 }, // Số tiền đã trả/thu từng phần
  dueDate: { type: String, default: '' }, // 'YYYY-MM-DD' (bắt buộc khi termType = 'timed', rỗng khi 'open_ended')
  hubRole: {
    type: String,
    enum: ['hub1_income', 'hub2_dining', 'hub3_family', 'hub4_personal'],
    default: 'hub4_personal'
  },
  status: { 
    type: String, 
    enum: ['pending', 'paid'], 
    default: 'pending',
    index: true
  },
  settledAccount: { type: String, default: 'Vietcombank' },
  paidDate: { type: String, default: '' },
  accountSynced: { type: Boolean, default: false },
  transactionId: { type: mongoose.Schema.Types.ObjectId, ref: 'Transaction', default: null },
  partialPayments: { type: [partialDebtPaymentSchema], default: [] },
  note: { type: String, default: '' }
}, { timestamps: true });

module.exports = mongoose.model('Debt', debtSchema);

