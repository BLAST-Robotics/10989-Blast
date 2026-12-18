# Membership form (Join Us)

The Join Us page (`/join`) replaces the old Google Form. Applications are saved in a MySQL database on Hostinger and the team is emailed about each one. For a student under 13, a parent or guardian must approve the application first, from a one-time link in an email.

## How it works

1. A visitor fills in `/join` (`src/pages/join.astro`). The page sends JSON to `POST /api/membership` (`src/pages/api/membership.ts`).
2. The API checks the answers, works out the student's age, and saves a row in `membership_applications` (table definition: `docs/membership-schema.sql`).
3. **Student 13 or older:** the row is saved as `not_required`, the student's own email or phone is kept, and the team gets an alert email. A short "we got your application" email goes to the parent or guardian, and also to the student if they gave an email address (once, if it is the same address).
4. **Student under 13:** no student email or phone is collected. The row is saved as `pending`, the parent or guardian gets an email with a link to `/join/consent/?t=TOKEN`, and the team gets an alert. The parent presses **I consent** or **I don't consent**; the answer and its time are stored, and the team is alerted. A parent who consents also gets a thank-you email saying what happens next (nothing is sent to the student). Only a hash of the link's token is stored. The link works for 14 days and answers once.
5. Medical details and the date of birth are never put in an email. Because anyone can type any address into the form, at most 5 applications a day may name one address (as the parent's or as the student's), so the form can't be used to flood someone's inbox; a sixth is refused with "try again tomorrow".

## Settings

Names are listed in `.env.example`. Real values never go in git (this repo is public).

- **Live site:** Vercel project settings > Environment Variables, for Production and Preview. A redeploy is needed after changing them. Required: `MEMBERSHIP_DB_HOST`, `MEMBERSHIP_DB_NAME`, `MEMBERSHIP_DB_USER`, `MEMBERSHIP_DB_PASSWORD` (`MEMBERSHIP_DB_PORT` defaults to 3306). For email: `GMAIL_USER`, `GMAIL_APP_PASSWORD`, `LEAD_ALERT_TO`, and optionally `MAIL_FROM`. Paste passwords without quotes (the quotes in `.env` are only for the file; the spaces in an app password are ignored).
- **Your computer:** a git-ignored `.env` file in the project root; `npm run dev` loads it (`src/lib/dev-env.ts`). Wrap a value in single quotes if it contains `#`, or it is cut short. Leave the email settings out locally so test submissions send nothing.
- **`.env.example` must stay blank.** It is committed to a public repo.

## Database

The database and user live in Hostinger (hPanel > Websites > Databases). The table is created by running `docs/membership-schema.sql` in phpMyAdmin. Under Databases > Remote MySQL the database must allow **Any Host**, because Vercel has no fixed IP addresses; the database user can reach only this database, so keep its password strong.

## Before going live

- [ ] Someone with Vercel access adds the settings above, then redeploys. **Do not merge to `master` before this**: the Join Us buttons point at the new page, and without the settings the form cannot save (visitors would be told to email instead).
- [ ] **Gmail sending account.** Emails go out through Gmail's SMTP server using an app password. In the Google account that will send them: turn on 2-Step Verification, then Security > 2-Step Verification > App passwords, create one named "Blast website", and put it in `GMAIL_APP_PASSWORD`. A Google Workspace admin can switch app passwords off; if the option is missing, ask them. Gmail limits sending (about 500 recipients a day for a free account, 2,000 for Workspace), far more than this form needs. Without these settings the application is still saved, but the parent is not emailed (the team alert says so). If the app password is ever exposed, delete it in the same Google page and make a new one.
- [ ] Test on a Vercel preview with fake students: one aged 16 (row `not_required`, team alert, no parent email) and one aged 11 with a parent address you control (row `pending`, parent email arrives, the link shows two buttons, **I consent** sets `approved` and alerts the team, a second click changes nothing). Then delete the test rows in phpMyAdmin.
- [ ] Update Keystone STEM Alliance's privacy policy (see below). The form's "Privacy policy" link points at it.
- [ ] Once live, point the "join" links on keystonestemai.org (Get Involved and the Blast Robotics program pages) at https://team10989.org/join/ instead of the Google Form.

## Day to day

- Read applications in phpMyAdmin (hPanel > Databases).
- A `pending` row with an empty `consent_email_sent_at` means the parent email never went out: contact the parent yourself.
- A `declined` row should be deleted, and the family not contacted.
- An expired or lost link: ask the parent to re-apply, or reset that row by hand. Unanswered under-13 rows stay `pending`; delete them if the family asks.
- Test rows are named `TEST-…`; delete them when done.

## Privacy policy text for keystonestemai.org

Keystone STEM Alliance is the organization that holds these records, and its policy is the one the form links to. When this form goes live, in `src/content/pages/privacy-policy.json` of the keystonestemai repo: update "Last updated"; take "Blast Robotics membership" out of the Google Forms line (it should read "Summer camp registration and volunteer forms are hosted on Google Forms."); add the first paragraph below under "Information we collect"; and replace the paragraph about children under 13 with the second.

> - **Blast Robotics membership application.** The application at [team10989.org/join](https://team10989.org/join/) is stored in a database we run with our web host, Hostinger. We keep the student's name, date of birth, grade, school, town and county; their answers about their experience, interests, availability, health and t-shirt size; their agreement to our liability and media terms; and a parent or guardian's name, email and phone. For a student 13 or older we also keep the student's own email or phone. Through Google's Gmail service we email our team about each application, send the approval email to a student under 13's parent or guardian, and send confirmation emails to the family (to the student as well, for a student 13 or older who gave an email address). We never put medical details or a date of birth in an email. We use this information only to review the application and to contact the family.

> Our programs serve students. When a student under 13 sends the Blast Robotics membership application, we ask only for what the application needs and never for the child's own email address or phone number. We email their parent or guardian a link to approve or decline the application, we do not review it until they approve, and we record their answer and when they gave it. Other registrations for minors, including text-message sign-ups for students under 18, are completed by a parent or guardian. A parent or guardian can ask to see or delete their child's information at any time, or decline approval, by emailing [hello@keystonestemai.org](mailto:hello@keystonestemai.org). If you believe a child has given us personal information without a parent's approval, contact us and we will delete it.
