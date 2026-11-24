/**
 * Creates (or upgrades) an admin account directly in the database.
 * Supports both async PostgreSQL and legacy SQLite database layers.
 */
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');

let db;
try {
    db = require(path.join(__dirname, '..', 'src', 'services', 'database'));
} catch (_) {
    db = require(path.join(__dirname, '..', 'src', 'database'));
}

function randomPassword() {
    return crypto.randomBytes(9).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, 12);
}

(async () => {
    if (db.initDatabase) {
        await db.initDatabase();
    }

    let [, , emailArg, passwordArg, businessNameArg] = process.argv;
    const email = (emailArg || 'admin@yourbusiness.local').trim().toLowerCase();
    const generatedPassword = !passwordArg;
    const password = passwordArg || randomPassword();
    const businessName = businessNameArg || 'My Business';

    const passwordHash = await bcrypt.hash(password, 10);
    const existing = await Promise.resolve(db.getUserByEmail(email));
    let user;

    if (existing) {
        user = await Promise.resolve(db.updateUser(existing.id, {
            role: 'admin',
            status: 'active',
            password_hash: passwordHash
        }));
        console.log(`Updated existing account #${user ? user.id : existing.id} (${email}) -> role=admin, status=active, password reset.`);
    } else {
        user = await Promise.resolve(db.createUser({ email, passwordHash, businessName, ownerName: '' }));
        if (user && user.id) {
            user = await Promise.resolve(db.updateUser(user.id, { role: 'admin', status: 'active' }));
        }
        console.log(`Created new admin account #${user ? user.id : '1'} (${email}).`);
    }

    console.log('');
    console.log('Log in at /login with:');
    console.log(`  Email:    ${email}`);
    console.log(`  Password: ${password}`);
    if (generatedPassword) {
        console.log('');
        console.log('(This password was auto-generated and is only ever shown here.');
    }

    if (db.closeDatabase) {
        await db.closeDatabase();
    }
})().catch(err => {
    console.error('Failed:', err);
    process.exit(1);
});
