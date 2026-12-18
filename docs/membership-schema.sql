-- Blast Robotics membership applications (written by api/membership.ts).
-- Run once in the Hostinger database, e.g. hPanel > Databases > phpMyAdmin > SQL tab.
-- All DATETIME columns are UTC. Safe to run twice (IF NOT EXISTS).
CREATE TABLE IF NOT EXISTS membership_applications (
  id                    INT UNSIGNED NOT NULL AUTO_INCREMENT,
  created_at            DATETIME NOT NULL,

  -- the student
  student_first         VARCHAR(80)  NOT NULL,
  student_last          VARCHAR(80)  NOT NULL,
  dob                   DATE         NOT NULL,
  age_at_submit         TINYINT UNSIGNED NOT NULL,
  grade                 VARCHAR(80)  NOT NULL,
  school                VARCHAR(200) NOT NULL,
  other_team            VARCHAR(80)  NOT NULL,
  town_county           VARCHAR(120) NOT NULL,
  -- the student's own contact details: NULL when the student is under 13 (never collected)
  student_email         VARCHAR(200) NULL,
  student_phone         VARCHAR(30)  NULL,
  student_contact_pref  VARCHAR(40)  NULL,

  -- parent or guardian (always required; emergency contact)
  parent_name           VARCHAR(120) NOT NULL,
  parent_email          VARCHAR(200) NOT NULL,
  parent_phone          VARCHAR(30)  NOT NULL,

  -- the student's answers
  experience            TEXT         NOT NULL,
  hopes                 TEXT         NOT NULL,
  skills                TEXT         NOT NULL,
  availability          VARCHAR(300) NOT NULL,
  siblings_interest     VARCHAR(20)  NOT NULL,
  heard_about           VARCHAR(200) NOT NULL,
  medical               TEXT         NOT NULL,   -- sensitive: never emailed
  tshirt                VARCHAR(20)  NOT NULL,
  dues_plan             VARCHAR(80)  NOT NULL,
  dues_note             VARCHAR(400) NULL,
  liability_ok          TINYINT(1)   NOT NULL,
  media_ok              TINYINT(1)   NOT NULL,
  source_page           VARCHAR(200) NULL,

  -- parent consent (students under 13)
  consent_status        ENUM('not_required','pending','approved','declined') NOT NULL,
  consent_token_hash    CHAR(64)     NULL,       -- SHA-256 of the link's token; the token itself is only in the email
  consent_expires_at    DATETIME     NULL,       -- link works for 14 days
  consent_email_sent_at DATETIME     NULL,       -- NULL while pending = the parent email did not go out
  consent_responded_at  DATETIME     NULL,

  PRIMARY KEY (id),
  UNIQUE KEY uq_consent_token (consent_token_hash),
  KEY idx_parent_email_created (parent_email(100), created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
