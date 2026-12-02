# Ticket Desk for Netlify

A shared ticket tracker for General Admission and Children Admission, built to be hosted on Netlify. It installs on phones, tablets and computers like a native app, and everyone who signs in views and edits the same data.

- Four-digit ticket numbers (GA-0001, CH-0001). Prefix, first number, count, price and tickets per row are editable.
- Sign-in with three roles: **admin** (manages accounts and edits), **editor** (edits), **viewer** (looks only).
- Changes reach other devices within a few seconds. Every change is recorded in the change history with who made it and when.
- PDF report of takings and which ticket numbers are sold and still available.

## How it is built

- `public/` is the web app (the page, styles, install files, offline support).
- `netlify/functions/api.mjs` is one serverless function that handles sign-in, accounts and the ticket data. Accounts, sessions and tickets are stored in Netlify Blobs, which every Netlify site has built in. There is no separate database to set up.
- Two people saving at the same moment both keep their changes. The function uses Netlify Blobs' conditional writes and retries if someone else saved first.

## Deploy (about five minutes)

### Option A: from GitHub (recommended)

1. Create a new GitHub repository and upload the contents of this folder to it.
2. In Netlify choose **Add new project**, then **Import an existing project**, and pick the repository.
3. Leave the settings as they are. They are read from `netlify.toml`. Choose **Deploy**.

### Option B: Netlify CLI

```
npm install -g netlify-cli
netlify login
netlify init
netlify deploy --prod
```

Use one of these two options rather than drag and drop. The function needs one package (`@netlify/blobs`) installed while the site is deployed, which drag and drop does not do.

## First sign-in

Open your site address and **create the first account straight away**. Whoever creates it becomes the admin, so do this before sharing the link. After that, press **Manage accounts** to add editors and viewers and give each person their username and password.

## Install it like an app

- **Chrome, Edge, Android:** press **Install app** at the top of the page, or use the browser's install option.
- **iPhone and iPad:** open the address in Safari, tap Share, then Add to Home Screen.

The app window opens without a connection, but it needs the internet to show and save tickets.

## Good to know

- **Your data** lives in Netlify Blobs for this site and stays when you redeploy. You can view or delete it in Netlify under your project's Blobs. Netlify does not back it up for you, so make a PDF report after each event.
- **Usage:** each signed-in device that has the app open checks for changes every 6 seconds. That is one small function call each time. If many devices stay open all day, watch the function usage on your Netlify plan. You can lower it by raising `6000` (milliseconds) in `public/app.js`, in the `connect` function.
- **Security:** passwords are stored as salted scrypt hashes. The sign-in cookie is HttpOnly and only sent over https. Ten wrong passwords in a row block that address and username for ten minutes. A removed or password-reset account is signed out straight away.
- **Limits:** up to 2,000 tickets per type. The latest 300 changes are kept in the history.
- **Running it on your computer:** `netlify dev` starts a local copy with its own temporary data.
- **Icons:** edit `scripts/make-icons.cjs` and run `node scripts/make-icons.cjs` to change them.
