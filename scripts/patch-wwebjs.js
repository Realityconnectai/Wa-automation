// scripts/patch-wwebjs.js — Automated, reproducible postinstall patch for whatsapp-web.js
// Fixes "Data passed to getter must include an id property ... but got undefined"
// Root cause: Injected/Utils.js spreads mediaOptions (an instance of MediaData),
// leaking internal properties (__x_id: { sentinel... }, parent, collection) into
// the outgoing Msg model and corrupting message.id.
// This patch cleans rawMediaProps and strips private model identifiers.

const fs = require('fs');
const path = require('path');

const targetFile = path.join(__dirname, '../node_modules/whatsapp-web.js/src/util/Injected/Utils.js');

function applyPatch() {
    if (fs.existsSync(targetFile)) {
        patchInjectedUtils();
    } else {
        console.log('Notice: node_modules/whatsapp-web.js not found, skipping Injected/Utils.js patch.');
    }

    patchClientJs();
}

function patchInjectedUtils() {
    let content = fs.readFileSync(targetFile, 'utf8');

    // Check if the comprehensive patch is already applied
    if (content.includes('delete message.__x_id;') && content.includes('message.id = newMsgKey;')) {
        console.log('✔ whatsapp-web.js is already patched with comprehensive media cleaner & message.id guard.');
        return;
    }

    // If an earlier simple patch was applied, clean it out first
    content = content.replace(
        /\n\s*if \(!message\.id\) \{\s*message\.id = newMsgKey;\s*\}/g,
        ''
    );
    content = content.replace(
        /\r\n\s*if \(!message\.id\) \{\s*message\.id = newMsgKey;\s*\}/g,
        ''
    );

    // Patch 1: Replace direct mediaOptions spread with clean JSON attributes
    const oldMediaSpreadLF = '...mediaOptions,\n            ...(mediaOptions.toJSON ? mediaOptions.toJSON() : {}),';
    const oldMediaSpreadCRLF = '...mediaOptions,\r\n            ...(mediaOptions.toJSON ? mediaOptions.toJSON() : {}),';
    const newMediaSpreadLF = '...(mediaOptions.toJSON ? mediaOptions.toJSON() : mediaOptions),';

    if (content.includes(oldMediaSpreadLF)) {
        content = content.replace(oldMediaSpreadLF, newMediaSpreadLF);
    } else if (content.includes(oldMediaSpreadCRLF)) {
        content = content.replace(oldMediaSpreadCRLF, newMediaSpreadLF);
    }

    // Patch 2: Add post-assembly cleanup after ...extraOptions, };
    const targetBlockLF = '...extraOptions,\n        };';
    const targetBlockCRLF = '...extraOptions,\r\n        };';
    const replacementLF = `...extraOptions,
        };

        // WORKPILOT MEDIA FIX: Guarantee MsgKey and strip internal MediaData properties
        message.id = newMsgKey;
        delete message.__x_id;
        delete message.collection;
        delete message.parent;
        delete message._uiObservers;`;

    if (content.includes(targetBlockLF)) {
        content = content.replace(targetBlockLF, replacementLF);
    } else if (content.includes(targetBlockCRLF)) {
        content = content.replace(targetBlockCRLF, replacementLF.replace(/\n/g, '\r\n'));
    } else {
        console.error('❌ Failed to apply patch: Could not locate insertion point in whatsapp-web.js Injected/Utils.js');
        process.exit(1);
    }

    fs.writeFileSync(targetFile, content, 'utf8');
    console.log('✔ Successfully applied comprehensive patch to whatsapp-web.js Injected/Utils.js.');
}

function patchClientJs() {
    // Patch 3: In Client.js, trigger onAppStateHasSyncedEvent if Socket.hasSynced is already true
    const clientFile = path.join(__dirname, '../node_modules/whatsapp-web.js/src/Client.js');
    if (!fs.existsSync(clientFile)) {
        return;
    }
    let clientContent = fs.readFileSync(clientFile, 'utf8');
    const searchPattern = "Socket.on('change:hasSynced', () => {\n                    window.onAppStateHasSyncedEvent();\n                });";
    const searchPatternCRLF = "Socket.on('change:hasSynced', () => {\r\n                    window.onAppStateHasSyncedEvent();\r\n                });";
    const patchReplacement = `Socket.on('change:hasSynced', () => {
                    window.onAppStateHasSyncedEvent();
                });
            if (window.require?.('WAWebSocketModel')?.Socket?.hasSynced) {
                window.onAppStateHasSyncedEvent();
            }`;

    // Also clean up any previously applied un-guarded patch
    const unGuardedPattern = "if (window.require('WAWebSocketModel').Socket.hasSynced) {\n                window.onAppStateHasSyncedEvent();\n            }";
    const unGuardedPatternCRLF = "if (window.require('WAWebSocketModel').Socket.hasSynced) {\r\n                window.onAppStateHasSyncedEvent();\r\n            }";
    const guardedReplacement = "if (window.require?.('WAWebSocketModel')?.Socket?.hasSynced) {\n                window.onAppStateHasSyncedEvent();\n            }";

    if (clientContent.includes(unGuardedPattern)) {
        clientContent = clientContent.replace(unGuardedPattern, guardedReplacement);
        fs.writeFileSync(clientFile, clientContent, 'utf8');
        console.log('✔ Upgraded Socket.hasSynced patch in Client.js with null-safe optional chaining.');
    } else if (clientContent.includes(unGuardedPatternCRLF)) {
        clientContent = clientContent.replace(unGuardedPatternCRLF, guardedReplacement.replace(/\n/g, '\r\n'));
        fs.writeFileSync(clientFile, clientContent, 'utf8');
        console.log('✔ Upgraded Socket.hasSynced patch in Client.js with null-safe optional chaining.');
    }

    if (!clientContent.includes("Socket?.hasSynced) {\n                window.onAppStateHasSyncedEvent();") &&
        !clientContent.includes("Socket?.hasSynced) {\r\n                window.onAppStateHasSyncedEvent();")) {
        if (clientContent.includes(searchPattern)) {
            clientContent = clientContent.replace(searchPattern, patchReplacement);
            fs.writeFileSync(clientFile, clientContent, 'utf8');
            console.log('✔ Successfully applied null-safe Socket.hasSynced patch to whatsapp-web.js Client.js.');
        } else if (clientContent.includes(searchPatternCRLF)) {
            clientContent = clientContent.replace(searchPatternCRLF, patchReplacement.replace(/\n/g, '\r\n'));
            fs.writeFileSync(clientFile, clientContent, 'utf8');
            console.log('✔ Successfully applied null-safe Socket.hasSynced patch to whatsapp-web.js Client.js.');
        }
    }

    const handlerPattern = "'onAppStateHasSyncedEvent',\n            async () => {";
    const handlerPatternCRLF = "'onAppStateHasSyncedEvent',\r\n            async () => {";
    const handlerReplacement = "'onAppStateHasSyncedEvent',\n            async () => {\n                if (this._hasSyncedHandled) return;\n                this._hasSyncedHandled = true;";
    if (!clientContent.includes('this._hasSyncedHandled')) {
        if (clientContent.includes(handlerPattern)) {
            clientContent = clientContent.replace(handlerPattern, handlerReplacement);
            fs.writeFileSync(clientFile, clientContent, 'utf8');
        } else if (clientContent.includes(handlerPatternCRLF)) {
            clientContent = clientContent.replace(handlerPatternCRLF, handlerReplacement.replace(/\n/g, '\r\n'));
            fs.writeFileSync(clientFile, clientContent, 'utf8');
        }
    }

    // Patch 4: Bypass Service Worker during local webVersionCache interception so pre-existing SW cache does not hijack requests
    const swInterceptionTarget = "if (versionContent) {\n            await this.pupPage.setRequestInterception(true);";
    const swInterceptionTargetCRLF = "if (versionContent) {\r\n            await this.pupPage.setRequestInterception(true);";
    const swBypassSnippet = "if (versionContent) {\n            try {\n                const cdp = await this.pupPage.createCDPSession();\n                await cdp.send('Network.enable');\n                await cdp.send('Network.setBypassServiceWorker', { bypass: true });\n            } catch (_) {}\n            if (typeof this.pupPage.setBypassServiceWorker === 'function') {\n                try { await this.pupPage.setBypassServiceWorker(true); } catch (_) {}\n            }\n            await this.pupPage.setRequestInterception(true);";

    if (!clientContent.includes('Network.setBypassServiceWorker')) {
        if (clientContent.includes(swInterceptionTarget)) {
            clientContent = clientContent.replace(swInterceptionTarget, swBypassSnippet);
            fs.writeFileSync(clientFile, clientContent, 'utf8');
            console.log('✔ Successfully added Service Worker bypass to Client.js initWebVersionCache.');
        } else if (clientContent.includes(swInterceptionTargetCRLF)) {
            clientContent = clientContent.replace(swInterceptionTargetCRLF, swBypassSnippet.replace(/\n/g, '\r\n'));
            fs.writeFileSync(clientFile, clientContent, 'utf8');
            console.log('✔ Successfully added Service Worker bypass to Client.js initWebVersionCache.');
        }
    }

    // Also guard Socket.on in Client.js if Socket is null/undefined
    clientContent = clientContent.replace(/Socket\.on\('change:hasSynced'/g, "Socket?.on?.('change:hasSynced'");

    // Patch 5: Guard upstream WAWebSocketModel dereferences in Client.js (lines ~147 and ~556)
    // Replace un-guarded: window.require('WAWebSocketModel').Socket
    // with null-safe: window.require?.('WAWebSocketModel')?.Socket
    const unGuardedModelRegex = /window\.require\('WAWebSocketModel'\)\.Socket/g;
    if (unGuardedModelRegex.test(clientContent)) {
        clientContent = clientContent.replace(unGuardedModelRegex, "window.require?.('WAWebSocketModel')?.Socket");
    }
    fs.writeFileSync(clientFile, clientContent, 'utf8');
    console.log('✔ Successfully applied null-safe optional chaining to upstream WAWebSocketModel.Socket references in Client.js.');

    if (clientContent.includes("Socket.on('change:hasSynced'")) {
        clientContent = clientContent.replace(/Socket\.on\('change:hasSynced'/g, "Socket?.on?.('change:hasSynced'");
        fs.writeFileSync(clientFile, clientContent, 'utf8');
        console.log('✔ Successfully guarded Socket?.on in Client.js.');
    }

    // Patch 6: Navigation-aware inject() + _hasSyncedHandled reset on main-frame navigation.
    // Root cause:
    //   1. When web.whatsapp.com reloads (~5m after linking or during post-auth redirect),
    //      Client.js's framenavigated listener calls await this.inject() without filtering
    //      child frames, without resetting this._hasSyncedHandled, and without serializing
    //      concurrent inject() calls or catching transient Execution context errors.
    //   2. Initial await this.inject() after page.goto() can throw Execution context was
    //      destroyed if WhatsApp Web performs a bootstrap redirect immediately after 'load'.
    const navTargetLF = `        await this.inject();

        this.pupPage.on('framenavigated', async (frame) => {
            if (frame.url().includes('post_logout=1') || this.lastLoggedOut) {
                this.emit(Events.DISCONNECTED, 'LOGOUT');
                await this.authStrategy.logout();
                await this.authStrategy.beforeBrowserInitialized();
                await this.authStrategy.afterBrowserInitialized();
                this.lastLoggedOut = false;
            }
            await this.inject();
        });`;
    const navTargetCRLF = navTargetLF.replace(/\n/g, '\r\n');
    const navReplacementLF = `        const runSafeInject = async (maxAttempts = 3) => {
            const myGen = (this._injectGen = (this._injectGen || 0) + 1);
            for (let attempt = 1; attempt <= maxAttempts; attempt++) {
                if (this._injectGen !== myGen) return;
                try {
                    await this.inject();
                    return;
                } catch (err) {
                    const msg = String(err && err.message ? err.message : err);
                    const isTransientNav = /Execution context was destroyed|Cannot find context|frame was detached|detached Frame|navigation/i.test(msg);
                    if (isTransientNav && attempt < maxAttempts && this.pupPage && !this.pupPage.isClosed()) {
                        await new Promise(r => setTimeout(r, 1200));
                        continue;
                    }
                    throw err;
                }
            }
        };
        this._runSafeInject = runSafeInject;

        await runSafeInject(3);

        this.pupPage.on('framenavigated', async (frame) => {
            try {
                if (this.pupPage && typeof this.pupPage.mainFrame === 'function' && frame !== this.pupPage.mainFrame()) {
                    return;
                }
                this._hasSyncedHandled = false;
                if (frame.url().includes('post_logout=1') || this.lastLoggedOut) {
                    this.emit(Events.DISCONNECTED, 'LOGOUT');
                    await this.authStrategy.logout();
                    await this.authStrategy.beforeBrowserInitialized();
                    await this.authStrategy.afterBrowserInitialized();
                    this.lastLoggedOut = false;
                }
                await runSafeInject(3);
            } catch (err) {
                const msg = String(err && err.message ? err.message : err);
                if (!/Execution context was destroyed|Target closed|Session closed|Cannot find context|detached/i.test(msg)) {
                    console.error('[wwebjs] framenavigated reinject error:', msg);
                }
            }
        });`;

    if (!clientContent.includes('this._runSafeInject = runSafeInject')) {
        if (clientContent.includes(navTargetLF)) {
            clientContent = clientContent.replace(navTargetLF, navReplacementLF);
            fs.writeFileSync(clientFile, clientContent, 'utf8');
            console.log('✔ Successfully applied navigation-aware inject() & _hasSyncedHandled reset patch to Client.js.');
        } else if (clientContent.includes(navTargetCRLF)) {
            clientContent = clientContent.replace(navTargetCRLF, navReplacementLF.replace(/\n/g, '\r\n'));
            fs.writeFileSync(clientFile, clientContent, 'utf8');
            console.log('✔ Successfully applied navigation-aware inject() & _hasSyncedHandled reset patch to Client.js.');
        }
    }
}

if (require.main === module) {
    applyPatch();
}

module.exports = { applyPatch };
