-- 0002_managed_services_and_appdata: D1 tables for cross-app service
-- revocation and appId-scoped capability bridge storage.
CREATE TABLE IF NOT EXISTS revoked_app_services(
  app_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  export_name TEXT NOT NULL,
  interface_version INTEGER NOT NULL,
  revoked_at TEXT NOT NULL,
  PRIMARY KEY(app_id, environment, export_name, interface_version)
);

CREATE TABLE IF NOT EXISTS app_scoped_kv(
  app_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(app_id, key)
);

CREATE TABLE IF NOT EXISTS release_runtime_metadata(
  release_id TEXT PRIMARY KEY,
  dev_only INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
