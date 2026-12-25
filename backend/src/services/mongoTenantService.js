import crypto from 'crypto';
import { MongoClient } from 'mongodb';
import { createLogger } from '../utils/logger.js';

const log = createLogger('mongo-tenant');

/**
 * Per-tenant MongoDB access.
 *
 * MongoDB-backed tenant apps (educationelly, educationelly-graphql, intervalai)
 * share the app's MongoDB cluster with production. A tenant must never hold the
 * cluster's admin credentials, so each tenant gets its own database
 * (tenant_<namespace>) and its own user, which can read and write that one
 * database and nothing else. The backend creates and drops both with the admin
 * connection from the shared credentials Secret; that connection string never
 * leaves the backend.
 */
class MongoTenantService {
  /**
   * Connection string for the tenant user, derived from the admin one: same
   * host and options, tenant credentials, tenant database, and authSource =
   * the tenant database (that is where the user is created).
   */
  buildTenantConnectionString(adminConnectionString, dbName, username, password) {
    const url = new URL(adminConnectionString);
    url.username = username;
    url.password = password;
    url.pathname = `/${dbName}`;
    url.searchParams.set('authSource', dbName);
    return url.toString();
  }

  /**
   * Create the tenant's database user (or reset its password if it exists).
   * @param {string} adminConnectionString - admin connection string whose path is the tenant database
   * @param {string} dbName - tenant database name (tenant_<namespace>)
   * @returns {Promise<{username: string, password: string, connectionString: string}>}
   */
  async ensureTenantUser(adminConnectionString, dbName) {
    const username = dbName;
    const password = crypto.randomBytes(24).toString('hex');
    const roles = [{ role: 'readWrite', db: dbName }];

    const client = new MongoClient(adminConnectionString, { serverSelectionTimeoutMS: 15000 });
    try {
      await client.connect();
      const db = client.db(dbName);
      const existing = await db.command({ usersInfo: username });
      if (existing.users && existing.users.length > 0) {
        await db.command({ updateUser: username, pwd: password, roles });
        log.info({ dbName }, 'Reset password of existing tenant MongoDB user');
      } else {
        await db.command({ createUser: username, pwd: password, roles });
        log.info({ dbName }, 'Created tenant MongoDB user');
      }
    } finally {
      await client.close().catch(() => {});
    }

    return {
      username,
      password,
      connectionString: this.buildTenantConnectionString(adminConnectionString, dbName, username, password)
    };
  }

  /**
   * Drop the tenant's user and database. Safe to call when neither exists.
   */
  async dropTenant(adminConnectionString, dbName) {
    const client = new MongoClient(adminConnectionString, { serverSelectionTimeoutMS: 15000 });
    try {
      await client.connect();
      const db = client.db(dbName);
      try {
        await db.command({ dropUser: dbName });
      } catch (error) {
        if (error?.code !== 11 && error?.codeName !== 'UserNotFound') {
          throw error;
        }
      }
      await db.dropDatabase();
      log.info({ dbName }, 'Dropped tenant MongoDB user and database');
    } finally {
      await client.close().catch(() => {});
    }
  }
}

const mongoTenantService = new MongoTenantService();
export default mongoTenantService;
