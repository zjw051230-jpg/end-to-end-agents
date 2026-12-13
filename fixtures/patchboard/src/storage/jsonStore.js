const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const DEFAULT_SEED_FILE = path.resolve(__dirname, '../../data/seed.json');

function copyData(data) {
  return JSON.parse(JSON.stringify(data));
}

function createJsonStore(options = {}) {
  const dataFile = path.resolve(options.dataFile || path.resolve(__dirname, '../../data/patchboard.json'));
  const seedFile = path.resolve(options.seedFile || DEFAULT_SEED_FILE);
  let state;

  function load() {
    if (state) return state;
    if (!fs.existsSync(dataFile)) {
      const seed = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
      fs.mkdirSync(path.dirname(dataFile), { recursive: true });
      writeFileAtomically(dataFile, seed);
    }
    state = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    if (!Array.isArray(state.projects) || !Array.isArray(state.issues)) {
      throw new Error(`Invalid Patchboard data file: ${dataFile}`);
    }
    return state;
  }

  function writeFileAtomically(file, value) {
    const directory = path.dirname(file);
    fs.mkdirSync(directory, { recursive: true });
    const temporaryFile = path.join(directory, `.${path.basename(file)}.${randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temporaryFile, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
      fs.renameSync(temporaryFile, file);
    } finally {
      if (fs.existsSync(temporaryFile)) fs.unlinkSync(temporaryFile);
    }
  }

  function save() {
    if (!state) load();
    writeFileAtomically(dataFile, state);
  }

  function read() {
    return copyData(load());
  }

  function update(mutator) {
    const result = mutator(load());
    save();
    return result === undefined ? undefined : copyData(result);
  }

  function replace(nextState) {
    state = copyData(nextState);
    save();
    return read();
  }

  return { dataFile, load, read, replace, save, update };
}

module.exports = { createJsonStore };
