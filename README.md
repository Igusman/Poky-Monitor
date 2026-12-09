# poky-monitor

דשבורד ניטור לשרת הביתי פוקי (Termux על אנדרואיד): Uptime, זיכרון, אחסון, סוללה, שירותים פעילים והתחברויות SSH אחרונות. בלי תלויות חיצוניות, רק Node.

## התקנה

```bash
cp .env.example .env
nano .env        # set a real DASHBOARD_PASSWORD
npm start        # or: npm run dev (restarts on every file change)
```

נכנסים מהדפדפן ל-`http://<poky-ip>:3000`. שם משתמש: כל שם. סיסמה: מה שב-`.env`.

## דרישות

- Node 20.6 ומעלה (בשביל `--env-file`)
- כרטיס הסוללה צריך את אפליקציית Termux:API ואת `pkg install termux-api`
- רשימת התחברויות ה-SSH עם שעות: מוסיפים ל-`~/.bashrc` את הרישום הבא (ובלעדיו הדשבורד מציג רק IP, מתוך ה-Log של sshd):

```bash
# Record SSH logins for poky-monitor
if [ -n "$SSH_CONNECTION" ]; then
  echo "$(date -Iseconds) ${SSH_CLIENT%% *}" >> ~/.ssh_logins.log
fi
```

  ומוודאים ש-`~/.bash_profile` טוען את `.bashrc` (שורה `source ~/.bashrc`).
- כרטיס התהליכים מציג כל Process של `node` ו-`python` (אפשר לשנות ב-`DETAIL_PROCESSES` ב-`.env`).

## אבטחה

- `.env` לא עולה לגיטהאב (מופיע ב-`.gitignore`). שם נמצאים הסיסמה וההגדרות האמיתיות.
- הכניסה מוגנת ב-HTTP Basic Auth. ה-HTTP עצמו לא מוצפן, אז ניגשים דרך Tailscale (שמצפין את התעבורה) ולא פותחים את ה-Port לאינטרנט.

## API

`GET /api/status` מחזיר JSON עם כל הנתונים שהדשבורד מציג.
