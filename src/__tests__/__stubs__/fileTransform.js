// Jest transform for image imports: the module exports the file name (see jest.config.js).
const path = require('path');

module.exports = {
  process(_src, filename) {
    return { code: `module.exports = ${JSON.stringify(path.basename(filename))};` };
  },
};
