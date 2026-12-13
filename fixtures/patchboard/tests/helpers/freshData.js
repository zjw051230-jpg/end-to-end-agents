const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SEED_FILE = path.resolve(__dirname, '../../data/seed.json');

function useFreshData(test) {
  let directory;
  let dataFile;
  test.beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'patchboard-test-'));
    dataFile = path.join(directory, 'board.json');
    fs.copyFileSync(SEED_FILE, dataFile);
  });
  test.afterEach(() => {
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
  });
  return () => dataFile;
}

module.exports = { useFreshData };
