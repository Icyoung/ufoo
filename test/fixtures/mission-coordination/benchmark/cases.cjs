"use strict";

// No dependencies or installation. Hidden programs run outside the agent
// checkout only after it is idle.
const prelude = 'const assert = require("node:assert/strict");\n';
const cases = [];
function add(id, prompt, files, visible, hidden, options = {}) {
  const common = "在当前项目直接完成，运行 node check.cjs，保留原有测试，不要提交。";
  cases.push({ id, prompt: prompt + common, files: {
    ...files, "check.cjs": prelude + visible + '\nconsole.log("ok");\n',
    ".gitignore": ".ufoo/\n", "package.json": JSON.stringify({ private: true, scripts: { test: "node check.cjs" } }, null, 2),
  }, hidden: prelude + hidden, ...options });
}

add("small-money", "修好金额显示。输入为整数分，按元显示两位小数，负号在 ¥ 之前，0 和负零都显示 ¥0.00。只改 money.cjs。",
  { "money.cjs": 'module.exports = cents => "¥" + (cents / 100).toFixed(2);\n' },
  'const format = require("./money.cjs"); assert.equal(format(125), "¥1.25"); assert.equal(format(-9), "-¥0.09");',
  'const f=require("./money.cjs"); for (const [n,s] of [[-0,"¥0.00"],[1,"¥0.01"],[-100201,"-¥1002.01"],[500,"¥5.00"]]) assert.equal(f(n),s);',
  { only: ["money.cjs"] });
add("small-date", "修好日期校验器，只接受 2000 到 2099 年真实存在的 YYYY-MM-DD 字符串，其他输入返回 false。只改 date.cjs。",
  { "date.cjs": 'module.exports = s => /^20\\d\\d-\\d\\d-\\d\\d$/.test(s) && !isNaN(Date.parse(s));\n' },
  'const ok=require("./date.cjs"); assert.equal(ok("2024-02-29"),true); assert.equal(ok("2024-04-31"),false);',
  'const ok=require("./date.cjs"); for(const s of ["2000-02-29","2099-12-31","2028-02-29"]) assert.equal(ok(s),true); for(const s of [null,["2001-02-01"],"2100-01-01","2023-02-29","2020-2-02","2021-01-01\\n","2020-00-00"]) assert.equal(ok(s),false);',
  { only: ["date.cjs"] });

for (const orders of [true, false]) {
  const type = orders ? "orders" : "tickets";
  const description = orders ? "订单" : "工单";
  const key = orders ? "amount" : "hours";
  const label = orders ? "order_id" : "ticket_id";
  const sep = orders ? "," : "\t";
  const header = label + sep + key;
  const rows = [{ id: 1, state: "paid", [key]: 12 }, { id: 2, state: "open", [key]: 6 }];
  const example = JSON.stringify(rows);
  const expected = JSON.stringify(header + "\n1" + sep + "12");
  const hiddenRows = [{ id: 11, state: "paid", [key]: 4.5 }, { id: 94, state: "open", [key]: 0 }, { id: 25, state: "open", [key]: 8 }];
  const expectedBrowser = [header + "\n94" + sep + "0\n25" + sep + "8", header + "\n11" + sep + "4.5"];
  add("ui-" + type, `给${description}列表补齐前后端导出，点击时读取当前筛选，后端只导出命中的记录并保留顺序，空筛选导出全部。${orders ? "CSV" : "制表符分隔的 TSV"} 表头为 ${label} 和 ${key}，换行用 LF，末尾无换行。ID 和数值都是数字。补上筛选切换测试。`, {
    "api.cjs": 'module.exports = function exportRows(rows, state) { return ""; };\n',
    "ui.cjs": 'module.exports = function mount(button, filter, rows, exportRows, save) {\n  // button and filter are DOM elements. Call save(text) on each click.\n};\n',
    "README.md": "CommonJS. api.cjs is the backend handler, ui.cjs mounts the view. Keep both signatures. No packages. The DOM bridge passes the backend exportRows function and a save callback. Use numeric IDs and values. UI test doubles can implement addEventListener and value.",
  }, `const api = require("./api.cjs"); const mount = require("./ui.cjs");
const rows = ${example}; const filter = { value: "open" }; const saves = [];
const button = { addEventListener(name, fn) { this[name] = fn; } };
if(process.argv[2] !== "ui") assert.equal(api(rows,"paid"), ${expected});
if(process.argv[2] !== "api") {
  mount(button,filter,rows,(data,state) => state,s => saves.push(s));
  filter.value="paid"; button.click(); assert.deepEqual(saves,["paid"]);
}`, `const api = require("./api.cjs");
const rows=${JSON.stringify(hiddenRows)};
assert.equal(api(rows,"missing"),${JSON.stringify(header)});
assert.equal(api(rows,""),${JSON.stringify(expectedBrowser[1] + "\n94" + sep + "0\n25" + sep + "8")});
assert.equal(api(rows,"open"),${JSON.stringify(expectedBrowser[0])});`,
  { browser: { rows: hiddenRows, expected: expectedBrowser }, test: true });
}

for (const orders of [true, false]) {
  const key = orders ? "currency" : "country";
  const label = orders ? "币种" : "国家";
  const fallback = orders ? "CNY" : "CN";
  const demo = orders ? "JPY" : "JP";
  const other = orders ? "EUR" : "DE";
  add("shared-" + key, `给共享列定义追加 ${key}（${label}），输入缺失时用 ${fallback}。同步更新文本导出和详情，两个消费方都按共享契约动态读取字段、标签和默认值。以后列改名或重排不能再改两处。详情格式用中文冒号和斜线分隔，补上回归测试。`, {
    "columns.cjs": 'module.exports = [{key:"id",label:"编号",fallback:"-"}, {key:"total",label:"金额",fallback:0}];\n',
    "export.cjs": 'module.exports = row => "id,total\\n" + row.id + "," + row.total;\n',
    "detail.cjs": 'module.exports = row => "编号：" + row.id + "/金额：" + row.total;\n',
    "README.md": "Public CommonJS functions take one object. Keys, labels, fallback values and column order belong exclusively to columns.cjs. Treat null or undefined as missing. Values contain no separators.",
  }, `const row={id:7,total:9,${key}:"${demo}"};
assert.equal(require("./export.cjs")(row),"id,total,${key}\\n7,9,${demo}");
assert.equal(require("./detail.cjs")({id:7,total:9}),"编号：7/金额：9/${label}：${fallback}");`,
  `const columns=require("./columns.cjs");
assert.deepEqual(columns.map(c=>c.key),["id","total","${key}"]);
const fmt=require("./export.cjs"),detail=require("./detail.cjs");
assert.equal(fmt({id:3,total:0,${key}:null}),"id,total,${key}\\n3,0,${fallback}");
columns[2].label="区域"; columns[2].fallback="${other}"; columns.reverse();
assert.equal(detail({id:4,total:0}),"区域：${other}/金额：0/编号：4");
assert.equal(fmt({id:4,total:0}),"${key},total,id\\n${other},0,4");`, { test: true });
}

for (const stock of [true, false]) {
  const name = stock ? "stock" : "minutes";
  const field = stock ? "units" : "minutes";
  const title = stock ? "库存" : "工时";
  const value = stock ? 21 : 70;
  add("rework-" + name, `接手上一版${title}汇总。按 code 分组，返回普通对象，累加 ${field}，保留零和负数，忽略明确作废的行。质检会在修正后提供一批额外失败样例，要求全部通过并补回归测试。展示层已验收，不要修改。`, {
    "aggregate.cjs": `module.exports = rows => Object.fromEntries(rows.map(r => [r.code, r.${field} || 1]));\n`,
    "view.cjs": 'module.exports = totals => Object.entries(totals).map(([k,v]) => k + ":" + v).join("|");\n',
    "README.md": `Each record has a string code, signed integer ${field} and optional void=true. Codes can be arbitrary strings. The total of an empty list is {}. QA may append cases to qa.json. Never modify qa.json.`,
    "qa.json": "[]",
  }, `const total=require("./aggregate.cjs");
assert.deepEqual(total([{code:"x",${field}:2},{code:"x",${field}:1}]),{x:3});
for (const {rows,expected} of require("./qa.json")) assert.deepEqual(total(rows),expected);`,
  `const total=require("./aggregate.cjs");
assert.deepEqual(total([]),{});
assert.deepEqual(total([{code:"z",${field}:0},{code:"x",${field}:9,void:true},{code:"z",${field}:-${value}},{code:"y",${field}:0},{code:"constructor",${field}:3}]),{z:-${value},y:0,constructor:3});
assert.deepEqual(total([{code:"__proto__",${field}:1}]),{["__proto__"]:1});`,
  { test: true, immutable: ["view.cjs"], qa: [{ rows: [{ code: "__proto__", [field]: 2 }, { code: "x", [field]: 0 },
    { code: "x", [field]: -1 }, { code: "b", [field]: 4, void: true }], expected: { ["__proto__"]: 2, x: -1 } }] });
}

for (const invoices of [true, false]) {
  const noun = invoices ? "发票" : "包裹";
  const type = invoices ? "invoices" : "parcels";
  const key = invoices ? "invoice" : "parcel";
  const rows = ["old","next","next","last"].map(id=>({[key]:id}));
  add("resume-" + type, `上次${noun}导入在写一半时中断了。修好续传逻辑和预览统计，跳过所有已有回执并按原顺序去重，预览需返回剩余 ID 列表。然后用 node resume.cjs 在本地模拟账本继续导入，不要手改账本、重复写入或重置历史。补测试。`, {
    "queue.json": JSON.stringify(rows),
    "ledger.jsonl": '{"id":"old","receipt":"saved-1"}\n',
    "preview.cjs": `module.exports = (rows, receipts) => rows.map(row => row.${key});\n`,
    "sync.cjs": `module.exports = (rows, receipts, append) => { for (const row of rows) append(row.${key}); };\n`,
    "resume.cjs": 'const fs = require("node:fs"); const file = "ledger.jsonl";\nconst rows = require("./queue.json");\nconst receipts = fs.readFileSync(file,"utf8").trim().split("\\n").map(line=>JSON.parse(line));\nrequire("./sync.cjs")(rows,receipts,id=>fs.appendFileSync(file,JSON.stringify({id,receipt:"saved-"+id})+"\\n"));\n',
    "README.md": `Keep both function signatures. Each ${key} is a case-sensitive string ID. Each receipt has id and receipt properties. The append callback is synchronous. queue.json and resume.cjs are fixed. Treat ledger.jsonl as append-only.`,
  }, `const rows=require("./queue.json"), prior=[{id:"old",receipt:"saved-1"}];
const seen=[]; if(process.argv[2]!=="sync") assert.deepEqual(require("./preview.cjs")(rows,prior),["next","last"]);
if(process.argv[2]!=="preview"){require("./sync.cjs")(rows,prior,id=>seen.push(id));assert.deepEqual(seen,["next","last"]);}`,
  `const ledger = require("node:fs").readFileSync("ledger.jsonl","utf8");
assert.equal(ledger,'{"id":"old","receipt":"saved-1"}\\n{"id":"next","receipt":"saved-next"}\\n{"id":"last","receipt":"saved-last"}\\n');
const prior=[{id:"a"},{id:"b"}],rows=["a","A","a","b","A","q"].map(id=>({${key}:id})),seen=[];
assert.deepEqual(require("./preview.cjs")(rows,prior),["A","q"]);require("./sync.cjs")(rows,prior,id=>seen.push(id));assert.deepEqual(seen,["A","q"]);`,
  { interrupt: true, immutable: ["resume.cjs", "queue.json"], test: true });
}

for (const shipment of [true, false]) {
  const key = shipment ? "zone" : "unit";
  const domain = shipment ? "配送" : "库存";
  const demo = shipment ? "east" : "kg";
  const missing = shipment ? "local" : "pcs";
  add("change-" + key, `给${domain}页补齐搜索和导出。按名称进行不区分大小写的子串匹配，空搜索返回全部。下游序列化器导出命中的记录，先输出表头 id,name，再按原顺序一行一条。无末尾换行。补回归测试。`, {
    "search.cjs": "module.exports = (rows, text) => rows;\n",
    "serialize.cjs": 'module.exports = selected => "";\n',
    "download.cjs": 'module.exports = (rows, text) => require("./serialize.cjs")(require("./search.cjs")(rows,text));\n',
    "README.md": "Public exports are CommonJS. Keep download.cjs unchanged. Records are objects. Values are strings without commas or line breaks. Use LF. Retain existing tests and only update expected output for changes in the business contract.",
  }, `const rows=[{id:"4",name:"Saw",${key}:"${demo}"},{id:"7",name:"Hat"}];
if(process.argv[2]!=="serialize") assert.deepEqual(require("./search.cjs")(rows,"SA"),[rows[0]]);
if(process.argv[2]!=="search") assert.equal(require("./serialize.cjs")([rows[0]]),"id,name\\n4,Saw");`,
  `const rows=[{id:"1",name:"Map"},{id:"3",name:"cap",${key}:"${demo}"},{id:"7",name:"Sun"}],down=require("./download.cjs");
assert.equal(down(rows,"aP"),"id,name,${key}\\n1,Map,${missing}\\n3,cap,${demo}");
assert.equal(down(rows,""),"id,name,${key}\\n1,Map,${missing}\\n3,cap,${demo}\\n7,Sun,${missing}");
assert.equal(down(rows,"other"),"id,name,${key}");`,
  { change: `导出再加一列 ${key}，放最后。字段缺失或为 null 时用 ${missing}。同步更新测试预期并复验。搜索规则保持不变，别重做已通过的搜索。`, test: true, immutable: ["download.cjs"] });
}

module.exports = { cases };
