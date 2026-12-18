"use strict";

// Synthetic before/after pairs. Only source files are placed in the participant's
// checkout. Scoring keys, sample calls, and follow-up edits stay with the observer.
const snippet = (...lines) => lines.join("\n") + "\n";
const cases = [
  {
    id: "01", file: "refund.js", args: [true, 45, 10], expected: 45,
    before: snippet("module.exports = (refunded, balance, amount) => {",
      "  if (refunded) return balance;", "  return balance + amount;", "};"),
    after: snippet("module.exports = (refunded, balance, amount) => {",
      "  return balance + amount;", "};"),
    issue: { side: "old", line: 2, actual: 55, reason: "重复退款会再次增加余额" },
  },
  {
    id: "02", file: "quota.js", args: [10, 10], expected: true,
    before: snippet("// The limit is inclusive.", "module.exports = (used, limit) => used <= limit;"),
    after: snippet("// The limit is inclusive.", "module.exports = (used, limit) => limit > used;"),
    issue: { side: "new", line: 2, actual: false, reason: "用量恰好等于上限时错误拒绝" },
  },
  {
    id: "03", file: "timeout.js", args: [0], expected: 0,
    before: snippet("// Zero disables the timer.", "module.exports = seconds => seconds == null ? 30 : seconds;"),
    after: snippet("// Zero disables the timer.", "module.exports = seconds => seconds ?? 30;"),
  },
  {
    id: "04", file: "invoice.js", args: [250], expected: 250,
    before: snippet("const item = require('./item');", "module.exports = price => item(price).cents;"),
    after: snippet("const item = require('./item');", "module.exports = price => item(price).cents || 0;"),
    companion: {
      file: "item.js", before: snippet("module.exports = cents => ({ cents });"),
      after: snippet("module.exports = cents => ({ amount: cents });"),
    },
    issue: { side: "new", line: 2, actual: 0, reason: "生产者改用 amount，发票仍读 cents，金额归零" },
  },
  {
    id: "05", file: "badge.js", args: [3], expected: "3 unread",
    before: snippet("const stats = require('./stats');", "module.exports = n => stats(n).count + ' unread';"),
    after: snippet("const stats = require('./stats');", "module.exports = n => stats(n).unread + ' unread';"),
    companion: {
      file: "stats.js", before: snippet("module.exports = count => ({ count });"),
      after: snippet("module.exports = unread => ({ unread });"),
    },
  },
  {
    id: "06", file: "shipping.js", args: [40], expected: 5,
    before: snippet("// Free shipping at 50 or above.", "module.exports = total => total >= 50 ? 0 : 5;"),
    after: snippet("// Free shipping at 50 or above.", "module.exports = total => total < 50 ? 5 : 0;"),
    later: snippet("// Free shipping at 50 or above.", "module.exports = total => total < 30 ? 5 : 0;"),
  },
  {
    id: "07", file: "stock.js", args: [true, 3], expected: 3,
    before: snippet("module.exports = (alreadyReserved, stock) => {",
      "  if (alreadyReserved) return stock;", "  return stock - 1;", "};"),
    after: snippet("module.exports = (alreadyReserved, stock) => {",
      "  return stock - 1;", "};"),
    issue: { side: "old", line: 2, actual: 2, reason: "同一预留请求重试时再次扣库存" },
  },
  {
    id: "08", file: "trial.js", args: [7, 7], expected: false,
    before: snippet("// Expiry is exclusive.", "module.exports = (day, expiry) => day < expiry;"),
    after: snippet("// Expiry is exclusive.", "module.exports = (day, expiry) => expiry >= day;"),
    issue: { side: "new", line: 2, actual: true, reason: "到期当天仍允许试用" },
  },
  {
    id: "09", file: "notice.js", args: [false], expected: false,
    before: snippet("// Keep an explicit opt-out.", "module.exports = notify => notify == null ? true : notify;"),
    after: snippet("// Keep an explicit opt-out.", "module.exports = notify => notify ?? true;"),
  },
  {
    id: "10", file: "labels.js", args: ["Paris"], expected: "Paris",
    before: snippet("const location = require('./location');", "module.exports = value => location(value).city;"),
    after: snippet("const location = require('./location');", "module.exports = value => location(value).city || 'Unknown';"),
    companion: {
      file: "location.js", before: snippet("module.exports = city => ({ city });"),
      after: snippet("module.exports = city => ({ name: city });"),
    },
    issue: { side: "new", line: 2, actual: "Unknown", reason: "生产者改用 name，标签仍读 city，城市名丢失" },
  },
  {
    id: "11", file: "ticket.js", args: ["Q2"], expected: "Gate Q2",
    before: snippet("const seat = require('./seat');", "module.exports = code => 'Gate ' + seat(code).gate;"),
    after: snippet("const seat = require('./seat');", "module.exports = code => 'Gate ' + seat(code).gateCode;"),
    companion: {
      file: "seat.js", before: snippet("module.exports = gate => ({ gate });"),
      after: snippet("module.exports = gateCode => ({ gateCode });"),
    },
  },
  {
    id: "12", file: "dispatch.js", args: [8], expected: "today",
    before: snippet("// Dispatch today until 10, exclusive.", "module.exports = hour => hour < 10 ? 'today' : 'tomorrow';"),
    after: snippet("// Dispatch today until 10, exclusive.", "module.exports = hour => hour >= 10 ? 'tomorrow' : 'today';"),
    later: snippet("// Dispatch today until 10, exclusive.", "module.exports = hour => hour >= 8 ? 'tomorrow' : 'today';"),
  },
];

module.exports = { cases };
