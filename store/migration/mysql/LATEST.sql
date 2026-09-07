-- system_setting
CREATE TABLE `system_setting` (
  `name` VARCHAR(256) NOT NULL PRIMARY KEY,
  `value` LONGTEXT NOT NULL,
  `description` TEXT NOT NULL
);

-- user
CREATE TABLE `user` (
  `id` INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `created_ts` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_ts` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `row_status` VARCHAR(256) NOT NULL DEFAULT 'NORMAL',
  `username` VARCHAR(256) NOT NULL UNIQUE,
  `role` VARCHAR(256) NOT NULL DEFAULT 'USER',
  `email` VARCHAR(256) NOT NULL DEFAULT '',
  `nickname` VARCHAR(256) NOT NULL DEFAULT '',
  `password_hash` VARCHAR(256) NOT NULL,
  `avatar_url` LONGTEXT NOT NULL,
  `description` VARCHAR(256) NOT NULL DEFAULT ''
);

-- user_setting
CREATE TABLE `user_setting` (
  `user_id` INT NOT NULL,
  `key` VARCHAR(256) NOT NULL,
  `value` LONGTEXT NOT NULL,
  UNIQUE(`user_id`,`key`)
);

-- memo
CREATE TABLE `memo` (
  `id` INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `uid` VARCHAR(256) NOT NULL UNIQUE,
  `creator_id` INT NOT NULL,
  `created_ts` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_ts` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `row_status` VARCHAR(256) NOT NULL DEFAULT 'NORMAL',
  `content` TEXT NOT NULL,
  `visibility` VARCHAR(256) NOT NULL DEFAULT 'PRIVATE',
  `pinned` BOOLEAN NOT NULL DEFAULT FALSE,
  `payload` JSON NOT NULL
);

-- memo_relation
CREATE TABLE `memo_relation` (
  `memo_id` INT NOT NULL,
  `related_memo_id` INT NOT NULL,
  `type` VARCHAR(256) NOT NULL,
  UNIQUE(`memo_id`,`related_memo_id`,`type`)
);

-- attachment
CREATE TABLE `attachment` (
  `id` INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `uid` VARCHAR(256) NOT NULL UNIQUE,
  `creator_id` INT NOT NULL,
  `created_ts` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_ts` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `filename` TEXT NOT NULL,
  `blob` MEDIUMBLOB,
  `type` VARCHAR(256) NOT NULL DEFAULT '',
  `size` INT NOT NULL DEFAULT '0',
  `memo_id` INT DEFAULT NULL,
  `storage_type` VARCHAR(256) NOT NULL DEFAULT '',
  `reference` TEXT NOT NULL DEFAULT (''),
  `payload` TEXT NOT NULL
);

-- idp
CREATE TABLE `idp` (
  `id` INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `uid` VARCHAR(256) NOT NULL UNIQUE,
  `name` TEXT NOT NULL,
  `type` TEXT NOT NULL,
  `identifier_filter` VARCHAR(256) NOT NULL DEFAULT '',
  `config` TEXT NOT NULL
);

-- inbox
CREATE TABLE `inbox` (
  `id` INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `created_ts` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `sender_id` INT NOT NULL,
  `receiver_id` INT NOT NULL,
  `status` TEXT NOT NULL,
  `message` TEXT NOT NULL
);

-- reaction
CREATE TABLE `reaction` (
  `id` INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `created_ts` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `creator_id` INT NOT NULL,
  `content_id` VARCHAR(256) NOT NULL,
  `reaction_type` VARCHAR(256) NOT NULL,
  UNIQUE(`creator_id`,`content_id`,`reaction_type`)  
);

-- memo_share
CREATE TABLE `memo_share` (
  `id`         INT          NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `uid`        VARCHAR(255) NOT NULL UNIQUE,
  `memo_id`    INT          NOT NULL,
  `creator_id` INT          NOT NULL,
  `created_ts` BIGINT       NOT NULL DEFAULT (UNIX_TIMESTAMP()),
  `expires_ts` BIGINT       DEFAULT NULL,
  FOREIGN KEY (`memo_id`) REFERENCES `memo`(`id`) ON DELETE CASCADE
);

CREATE INDEX `idx_memo_share_memo_id` ON `memo_share`(`memo_id`);

-- user_identity
CREATE TABLE `user_identity` (
  `id`         INT          NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `user_id`    INT          NOT NULL,
  `provider`   VARCHAR(256) NOT NULL,
  `extern_uid` VARCHAR(256) NOT NULL,
  `created_ts` BIGINT       NOT NULL DEFAULT (UNIX_TIMESTAMP()),
  `updated_ts` BIGINT       NOT NULL DEFAULT (UNIX_TIMESTAMP()),
  UNIQUE (`provider`, `extern_uid`),
  UNIQUE (`user_id`, `provider`)
);

CREATE INDEX `idx_user_identity_user_id` ON `user_identity`(`user_id`);

-- Independently versioned journal schema; do not advance upstream schemaVersion.
CREATE TABLE IF NOT EXISTS journal_entry (uid VARCHAR(36) PRIMARY KEY, creator_id INTEGER NOT NULL, entry_date VARCHAR(10) NOT NULL, title TEXT NOT NULL, content LONGTEXT NOT NULL, version BIGINT NOT NULL, created_ts BIGINT NOT NULL, updated_ts BIGINT NOT NULL, deleted_ts BIGINT NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS journal_revision (revision_uid VARCHAR(36) PRIMARY KEY, entry_uid VARCHAR(36) NOT NULL, creator_id INTEGER NOT NULL, source_version BIGINT NOT NULL, entry_date VARCHAR(10) NOT NULL, title TEXT NOT NULL, content LONGTEXT NOT NULL, reason VARCHAR(32) NOT NULL, created_ts BIGINT NOT NULL, state_hash VARCHAR(64) NOT NULL);
CREATE TABLE IF NOT EXISTS journal_attachment (uid VARCHAR(36) PRIMARY KEY, creator_id INTEGER NOT NULL, entry_uid VARCHAR(36) NOT NULL, filename TEXT NOT NULL, mime_type VARCHAR(128) NOT NULL, size BIGINT NOT NULL, storage_type VARCHAR(16) NOT NULL, reference TEXT NOT NULL, payload TEXT NOT NULL, status VARCHAR(16) NOT NULL, created_ts BIGINT NOT NULL, content_hash VARCHAR(64) NOT NULL);
CREATE TABLE IF NOT EXISTS journal_attachment_ref (entry_uid VARCHAR(36) NOT NULL, attachment_uid VARCHAR(36) NOT NULL, revision_uid VARCHAR(36) NOT NULL, PRIMARY KEY(entry_uid, attachment_uid, revision_uid));
CREATE TABLE IF NOT EXISTS journal_mutation (creator_id INTEGER NOT NULL, request_id VARCHAR(36) NOT NULL, entry_uid VARCHAR(36) NOT NULL, operation VARCHAR(32) NOT NULL, request_hash VARCHAR(64) NOT NULL, result_version BIGINT NOT NULL, deleted_ts BIGINT NOT NULL, purged INTEGER NOT NULL DEFAULT 0, created_ts BIGINT NOT NULL, PRIMARY KEY(creator_id,request_id));
CREATE TABLE IF NOT EXISTS journal_file_cleanup (uid VARCHAR(36) PRIMARY KEY, creator_id INTEGER NOT NULL, storage_type VARCHAR(16) NOT NULL, reference TEXT NOT NULL, payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_ts BIGINT NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS journal_setting (creator_id INTEGER PRIMARY KEY, timezone VARCHAR(128) NOT NULL);
CREATE INDEX journal_entry_owner_date ON journal_entry (creator_id, deleted_ts, entry_date, created_ts, uid);
CREATE INDEX journal_revision_owner ON journal_revision (creator_id, entry_uid, created_ts);
CREATE INDEX journal_attachment_owner ON journal_attachment (creator_id, entry_uid, status);
CREATE INDEX journal_mutation_entry ON journal_mutation (creator_id, entry_uid, purged);
CREATE TABLE journal_schema_migration (version INTEGER PRIMARY KEY, checksum VARCHAR(64) NOT NULL, status VARCHAR(16) NOT NULL, applied_ts BIGINT NOT NULL);
INSERT INTO journal_schema_migration(version,checksum,status,applied_ts) VALUES(1,'26c8c6f24a8c8a66bada2c50a361dca0be0420362d008152fa925f6518255873','applied',0);
