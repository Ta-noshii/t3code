# Import browser sessions

Import cookies from another browser into the desktop app's [preview browser](./browser.md) so you can reuse existing signed-in sessions.

## Import a profile

1. Close the source browser.
2. Open **Settings → Browser → Browser profiles → Add profile** and choose a browser under **Import from**.
3. Allow any OS keyring unlock prompt.

This is a one-time copy—later login changes stay separate, and some sites may still require signing in again.

## Platform notes

- **macOS (Safari)**: Requires temporary **Full Disk Access** (grant in System Settings, quit/reopen T3 Code if macOS requires it, then reopen the import wizard). You can revoke Full Disk Access afterward.
- **Windows**: Supports Firefox, Zen, and Helium profiles using standard encryption. Other Chromium browsers use app-bound encryption and cannot be imported.
- Partitioned cookies are skipped on all platforms. Administrators can disable cookie import via [managed policy](./managed-policy.md#other-capabilities).

## Notion

When the Notion page asks you to log in, choose **Use my browser's login**. Your browser opens, and if you're signed in to Notion there it asks to open T3 Code and logs you in. This works on Windows and Linux, including with Chrome and Edge.

T3 Code opens `notion://` links while it waits, up to 10 minutes. Afterwards the Notion app gets them back if you have it installed.

### A page for each thread

In the desktop app, open **Notion** in a thread's right panel and choose **Create page**. That page then opens whenever you open Notion in this thread. To use a page you already have, open it under **All of Notion** and choose **Use this page for the thread**. Agents can find the page of their thread, and set one if you ask them to.

### Start page

Notion opens the page you visited last. To always start on one page, such as a to-do board, add its link to `<t3-home>/userdata/settings.json`. For a database, copy the link of the view you want:

```json
{ "notionPage": "https://app.notion.com/p/<page>?v=<view>" }
```
