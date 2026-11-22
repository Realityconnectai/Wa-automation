'use strict';

const path = require('path');
const defaultChrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

module.exports = {
    use: {
        baseURL: process.env.E2E_BASE_URL || 'http://127.0.0.1:3101',
        headless: true,
        trace: 'retain-on-failure',
        screenshot: 'only-on-failure',
        video: 'retain-on-failure'
    },
    projects: [
        { name: 'chromium', use: { browserName: 'chromium', launchOptions: { executablePath: process.env.E2E_CHROME_PATH || defaultChrome } } },
        { name: 'firefox', use: { browserName: 'firefox' } },
        { name: 'webkit', use: { browserName: 'webkit' } }
    ],
    outputDir: path.join(__dirname, 'test-suite-output', 'playwright')
};
