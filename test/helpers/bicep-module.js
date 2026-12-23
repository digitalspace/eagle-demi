'use strict';

const assert = require('node:assert');

/** The `module` call in `main` that deploys `modulePath`, up to the next module call. */
// slice(1) skips the text before the first call, where an `import` can name the same path.
const moduleBlock = (main, modulePath) => main.split(/^module /m).slice(1).find(b => b.includes(`'${modulePath}'`));

/** The value an app setting is given, skipping comment lines between name and value. */
const settingValue = (src, name) =>
  new RegExp(`name: '${name}'\n(?:\\s+//.*\n)*\\s+value: (.+)$`, 'm').exec(src)?.[1];

// A param line absent from the file deploys main.bicep's default, passed in as `fallback`.
// A line present but not a plain literal fails here, so a misread cannot pass an implication.
const paramValue = (params, name) => new RegExp(`^param ${name} = (.+)$`, 'm').exec(params)?.[1].trim();
const stringParam = (params, name, fallback) => {
  const raw = paramValue(params, name);
  if (raw === undefined) return fallback;
  assert.match(raw, /^'[^']*'$/, `param ${name} = ${raw} is not a plain string literal`);
  return raw.slice(1, -1);
};
const boolParam = (params, name, fallback) => {
  const raw = paramValue(params, name) ?? String(fallback);
  assert.match(raw, /^(true|false)$/, `param ${name} = ${raw} is not a bare true or false`);
  return raw === 'true';
};

module.exports = { moduleBlock, settingValue, stringParam, boolParam };
