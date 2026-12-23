# MyDigitalWorld

A responsive Vue 3 content editor with a local JSON mode and a Netlify-hosted mode for secure access from anywhere.

## Run locally

```sh
npm install
npm run serve
```

This starts the Vue development server and the local JSON API. The local API stores data in `server/data/database.json`, which is ignored by Git. Its default login password is `Suresh@7989`; set `APP_PASSWORD` or `VUE_APP_LOGIN_PASSWORD` to override it.

## Deploy to Netlify

The Netlify build publishes the Vue app and routes `/api/*` to a serverless function. App content and image files are stored in the persistent `mydigitalworld` Netlify Blobs store. Each image uploads separately to stay within Netlify's function request-size limits.

1. Push this project to a Git provider and import it as a site in Netlify. The included `netlify.toml` configures the build.
2. In Netlify environment variables, set `APP_PASSWORD` to a unique password with at least 11 characters. Give it the **Functions** scope. Do not put this value in source code or a `VUE_APP_*` variable. Longer passwords are strongly recommended for a public site.
3. Deploy the site. The API requires a server-validated, HttpOnly session cookie; all workspace and image endpoints require sign-in.
4. This working copy's local workspace data was cleared. Skip migration to start with a clean, empty workspace. If you have a separate JSON backup to import, place it at `server/data/database.json`, then create a Netlify personal access token and get the site's ID. In PowerShell, set them for the current terminal and run:

   ```powershell
   $env:NETLIFY_SITE_ID = "your-netlify-site-id"
   $env:NETLIFY_AUTH_TOKEN = "your-netlify-personal-access-token"
   npm run migrate:netlify
   ```

   The command imports `server/data/database.json` into Netlify Blobs and prints only item counts. It refuses to overwrite an existing hosted database unless `--replace` is explicitly supplied. Keep the token private and remove it from the terminal environment after migration.

5. Redeploy after setting or changing Netlify environment variables. Sign in to the Netlify site with the `APP_PASSWORD` you configured.

Netlify Blobs provides persistent app data across deploys. This app is designed as a single-owner workspace protected by one shared password, not a multi-user account system. The separate edit-lock password only controls the interface; sign-in protects the API.

## Data and development

- The local JSON file is not automatically uploaded during deploy. Use the migration command when you are ready to move your data.
- Set `MYDIGITALWORLD_DATA_FILE` locally to use a different JSON file.
- `npm run lint` checks the Vue project, and `npm run build` creates the production site.
- Local image limits are 650 KiB per image and 10 images per text-and-images field.
- Tabs, frames, and fields refresh every five seconds while the app is visible. Image bytes are served separately and cached.

The local Node server is for local development. Do not expose it directly to the internet; use the Netlify deployment and its authenticated API.
