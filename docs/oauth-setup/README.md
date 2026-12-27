# Google Drive OAuth setup

Tsubasa connects to Google Drive through a Desktop app OAuth JSON file created in Google Cloud Console. You can reuse one OAuth JSON file for all of your accounts, or create a separate Cloud project and JSON file per account.

**One OAuth JSON file for all accounts** works for most personal pools. You configure Google Cloud Console once and keep one JSON file to reuse for every account or on a new machine.

- **100-account lifetime cap.** Being unverified limits the project to 100 distinct Google accounts total, and revoking an account does not free a slot.
- **Shared project dependency and quota.** Linked accounts share the project's Drive API request quota, and deleting the Cloud project or losing its owning account stops token refresh for all of them until you re-authorize with a new project. Limits like the 750 GB daily upload cap are still tracked individually per account.

**Separate OAuth JSON file per account** keeps every account isolated. Each account gets its own Cloud project request quota with no shared 100-account cap, and losing one account or project never affects the rest. The tradeoff is repeating the Cloud Console setup for each account (which is very tedious).

## 1. Enable the Google Drive API

1. Open the [Google Drive API page](https://console.cloud.google.com/marketplace/product/google/drive.googleapis.com) in Google Cloud Console.
2. Switch to the Google account that will own this Cloud project. If you are reusing one OAuth JSON file, use one account such as your main account. If you want separate projects per account, switch to the account you want to add. If prompted with the welcome modal, select your country, check **Terms of Service**, and click **Agree and continue**.

   <p align="center">
     <img src="screenshots/1a.png" alt="Google Cloud Terms of Service dialog" />
   </p>

3. Dismiss the free trial banner if shown, click **Enable**, and wait for the API to process.

   <p align="center">
     <img src="screenshots/1b.png" alt="Enable Google Drive API" />
   </p>

4. Dismiss any Gemini Cloud Assist or project notices, then select **OAuth consent screen** in the left sidebar.

   <p align="center">
     <img src="screenshots/1c.png" alt="Google Drive API details with OAuth consent screen in sidebar" />
   </p>

## 2. Configure the OAuth consent screen

1. Under **OAuth Overview**, click **Get started**.

   <p align="center">
     <img src="screenshots/2a.png" alt="Google Auth Platform Overview" />
   </p>

2. **App Information.** Enter `Tsubasa~` as **App name**, pick your email under **User support email**, and click **Next**.

   <p align="center">
     <img src="screenshots/2b.png" alt="App Information step" />
   </p>

3. **Audience.** Select **External** and click **Next**.

   <p align="center">
     <img src="screenshots/2c.png" alt="Audience step set to External" />
   </p>

4. **Contact Information.** Enter an email address for Google project notifications, such as the same account or your main email, and click **Next**.

   <p align="center">
     <img src="screenshots/2d.png" alt="Contact Information step" />
   </p>

5. **Finish.** Check **I agree to the Google API Services: User Data Policy**, click **Continue**, and click **Create**.

   <p align="center">
     <img src="screenshots/2e.png" alt="Finish step with User Data Policy checked" />
   </p>

## 3. Fill in branding and publish to production

External apps left in **Testing** expire refresh tokens every 7 days, which forces weekly reauthorization. Switching to **In production** avoids that expiry, and Google requires a valid app name, support email, homepage URL, privacy policy URL, and authorized domain before allowing it.

Tsubasa is strictly self-hosted, collects no user data, and keeps all credentials and files on your own machine and Google accounts. You can read the policy at [tsubasa.moe.page/data-policy](https://tsubasa.moe.page/data-policy/).

1. Select **Branding** in the left sidebar and dismiss the menu tooltip if it appears.
2. Fill in the fields below and click **Save**.

   | Field | Value |
   |---|---|
   | `Application home page` | `https://tsubasa.moe.page/` |
   | `Application privacy policy link` | `https://tsubasa.moe.page/data-policy/` |
   | `Authorized domain 1` | `moe.page` |
   | `Developer contact information` | The email address you entered earlier |

   <p align="center">
     <img src="screenshots/3a.png" alt="Branding fields filled in" />
   </p>

3. Select **Audience** in the left sidebar and click **Publish app**.

   <p align="center">
     <img src="screenshots/3b.png" alt="Audience page with Publish app button" />
   </p>

4. Click **Confirm** in the **Push to production?** dialog.

   <p align="center">
     <img src="screenshots/3c.png" alt="Push to production confirmation dialog" />
   </p>

## 4. Create and download the OAuth client

1. Select **Clients** in the left sidebar and click **Create client**.

   <p align="center">
     <img src="screenshots/4a.png" alt="Clients page with Create client button" />
   </p>

2. Set **Application type** to **Desktop app** and **Name** to `tsubasa`, leave the AI-powered agent checkbox unchecked, and click **Create**. Always choose **Desktop app** for both the desktop app and the localhost web server; **Web application** clients do not work.

   <p align="center">
     <img src="screenshots/4b.png" alt="Create OAuth client ID form set to Desktop app" />
   </p>

3. In the **OAuth client created** dialog, click **Download JSON**. Store the file safely, because Google does not let you view or download the client secret again once you close the dialog.

   <p align="center">
     <img src="screenshots/4c.png" alt="OAuth client created dialog with Download JSON button" />
   </p>

## 5. Sign in and authorize your account

1. Click **Add account** or drag and drop the downloaded JSON file onto the Tsubasa sidebar. Under **Connected accounts**, click **Copy** next to **AUTHORIZE LINK** and open it in a new tab in the browser signed into the Google account you want to link. Google prompts you to choose an account, and it does not have to match the account that owns the Cloud project.

   You can also place the JSON file directly in `.oauths/`, or run `npm run tsubasa -- auth add <credentials.json>` to print the URL and open the sign-in page in your default browser automatically.

   <p align="center">
     <img src="screenshots/5a.png" alt="Tsubasa sidebar showing the imported credential under Connected accounts with the Copy button for Authorize Link" />
   </p>

2. Because you are signing into your own unverified Cloud project, Google shows **Google hasn't verified this app**. Click **Advanced**, then click **Go to Tsubasa~ (unsafe)**.

   <p align="center">
     <img src="screenshots/5b.png" alt="Unverified app warning expanded to show Go to Tsubasa link" />
   </p>

3. Click **Continue** on **Sign in to Tsubasa~**.

   <p align="center">
     <img src="screenshots/5c.png" alt="Sign in to Tsubasa consent screen" />
   </p>

4. On **Tsubasa~ wants access to your Google Account**, verify that **See, edit, create, and delete all of your Google Drive files** is checked, then click **Continue**.

   <p align="center">
     <img src="screenshots/5d.png" alt="Google Drive scope permission screen" />
   </p>

5. Once **Account linked** appears, close the browser tab and return to Tsubasa. Tsubasa saves `<email>.json` and `<email>.tokens.json` in `.oauths/`. To add another account with the same OAuth JSON file, import your downloaded JSON file again and sign into the next Google account.

   <p align="center">
     <img src="screenshots/5e.png" alt="Account linked confirmation screen" />
   </p>
