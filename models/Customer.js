const mongoose = require('mongoose');

const customerSchema = new mongoose.Schema({
  customerKey: { type: String, required: true, trim: true, unique: true, index: true },
  customerName: { type: String, required: true, trim: true },
  phone: { type: String, default: '', trim: true },
  note: { type: String, default: '', trim: true }
}, { timestamps: true });

module.exports = mongoose.model('Customer', customerSchema);
