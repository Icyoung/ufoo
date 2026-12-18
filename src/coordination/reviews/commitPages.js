"use strict";

const { stop } = require("./commitSafety");

// Native transports clip tool results at 12,000 characters *after* JSON
// serialization. Leave space for the result envelope and count escapes.
const PAGE_BUDGET = 11776;
const encodedLength = text => JSON.stringify(text).length - 2;

function pageSlice(text, offset, budget = PAGE_BUDGET) {
  let low = 0;
  let high = Math.min(budget, text.length - offset);
  if (encodedLength(text.slice(offset, offset + high)) <= budget) low = high;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (encodedLength(text.slice(offset, offset + middle)) <= budget) low = middle;
    else high = middle - 1;
  }
  // Do not split a Unicode character across two tool calls.
  if (offset + low < text.length && /[\uD800-\uDBFF]/.test(text[offset + low - 1])) low--;
  if (low <= 0 && offset < text.length) stop("missing_coverage");
  return text.slice(offset, offset + low);
}

function textPages(text) {
  const pages = [];
  for (let offset = 0; offset < text.length;) {
    const page = pageSlice(text, offset);
    pages.push(page);
    offset += page.length;
  }
  return pages;
}

module.exports = { PAGE_BUDGET, encodedLength, pageSlice, textPages };
