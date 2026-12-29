// Script isolation harnesses run the publication controller without its ESM imports.
const fs = require('node:fs');
const path = require('node:path');
module.exports = fs.readFileSync(path.join(__dirname,'../src/modules/paymentProgress.js'),'utf8').replace(/^export /gm,'') + '\n';
