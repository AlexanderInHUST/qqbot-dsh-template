import fs from 'node:fs';
import assert from 'node:assert/strict';

const file = process.argv[2];
let source = fs.readFileSync(file, 'utf8');
const start = source.indexOf('async function prepareRequestExtensions(');
const end = source.indexOf('\n}', start) + 2;
assert(start >= 0 && end > start, '找不到 DeepSeek 请求序列化入口');
const original = source.slice(start, end);
assert.equal(original.split('= JSON.stringify(').length, 3, 'DeepSeek 序列化路径已变更');
function qqRequestJson(body) {
  return JSON.stringify(body, (key, value) => typeof value === 'string' ? value.toWellFormed() : value);
}
const patched = original.replaceAll('= JSON.stringify(', '= qqRequestJson(');
const sample = { messages: [{ content: [{ text: '中文🐟\ud83d\n\\ud83d' }] }] };
assert.equal(JSON.parse(qqRequestJson(sample)).messages[0].content[0].text, '中文🐟�\n\\ud83d');
source = source.slice(0, start) + qqRequestJson.toString() + '\n' + patched + source.slice(end);
fs.writeFileSync(file, source);
