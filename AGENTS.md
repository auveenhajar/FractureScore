# FractureScore

FractureScore is a connected orthopedic research prototype for independent, blinded fracture-healing assessments on paired anteroposterior (AP) and lateral radiographs. Administrators upload cases, manage reviewers and repeat-review settings, track completion, and export research data as CSV. Physician reviewers work through assigned cases and score four cortices using the modified Radiographic Union Scale for Tibial fractures (mRUST). Each cortex takes a score of 1–4 or N/A; any N/A makes the assessment unscorable and requires a note.

## Repository map

- `index.html` — single-page entry point and DOM shell; loads `styles.css`, Supabase JS v2 from jsDelivr, then `app.js`.
- `app.js` — vanilla JavaScript in labeled sections: admin dashboard and inventory, reviewer workspace and image viewer, scoring and CSV export, Supabase integration, and install onboarding. Startup restores the session; `refresh()` loads role-specific data and renders the workspace. Generated markup uses inline event handlers, so keep their functions accessible from the classic script.
- `styles.css` — shared and role-specific styles, responsive scoring layout, viewer interactions, and install screens. Check later overrides when changing a selector; desktop shows both radiographs, while smaller screens can switch between AP and lateral views.
- `manifest.webmanifest`, `icon.png`, `icon-192.png` — home-screen metadata and icons. The app has no service worker and needs network access.
- `README.md` — brief deployment and study-testing notes. Its reviewer email sign-in instructions are outdated: the current UI takes a name and generated access key and derives the Supabase Auth identifier from the name.

## Supabase contract

- The browser uses a publishable key and Supabase Auth. Administrators sign in with email and password. The `manage-reviewers` Edge Function creates and deactivates reviewer accounts and resets access keys.
- The admin dashboard reads `profiles`, `cases`, `assignments`, `assessments`, and `study_settings`. Radiograph pairs are stored in the `radiographs` bucket. The client calls `sync_reviewer_queues` after assignment-affecting changes and `delete_radiograph_cases` before removing the corresponding storage objects.
- The reviewer workspace uses `next_review` and `reviewer_progress` for the current assignment and daily progress; `submit_review` saves the rating. Preserve blinding and keep eligibility and repeat timing on the backend. The developer date preview only affects streak display.
- The Supabase schema, policies, RPC implementations, and Edge Function source are outside this repository. `reviewer-progress.sql`, referenced by the README, is not checked in. Keep service-role credentials out of the frontend.

## Running and verifying

- GitHub Pages serves the repository root directly. There is no build step, package manager setup, or automated test suite. Keep asset paths relative so they work under the Pages repository path.
- Run `node --check app.js` for a syntax check. For browser checks, serve the root with `python3 -m http.server 8000 --bind 127.0.0.1` and open `http://localhost:8000/`. Authenticated workflows use the Supabase project configured in `app.js`, even when served locally.
- Use synthetic radiographs and test accounts for backend checks. The built-in six-case demo is useful for basic scoring, but is insufficient for repeat eligibility testing; use a larger synthetic dataset and account for the backend's submission-day rules.
