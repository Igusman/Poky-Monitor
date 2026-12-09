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
- מומלץ `HOST=<כתובת ה-Tailscale של השרת>` ב-`.env`: ככה רק מכשירים ברשת ה-Tailscale שלך מגיעים לדשבורד, ולא כל מי שמחובר לאותו Wi-Fi. אם הכתובת עוד לא קיימת בעלייה, השרת מנסה שוב כל 10 שניות.
- אחרי `MAX_FAILURES` סיסמאות שגויות (ברירת מחדל 5), ה-IP נחסם ל-`BLOCK_MINUTES` דקות (ברירת מחדל 15). הניסיונות מופיעים בדשבורד וב-Log.
- Security Headers (CSP, X-Frame-Options ועוד) מונעים הטמעה של הדשבורד באתר אחר וטעינת סקריפטים זרים.

## HTTPS עם mkcert

אם מוגדרים `TLS_CERT` ו-`TLS_KEY` ב-`.env`, הדשבורד עולה ב-HTTPS. בלעדיהם, ב-HTTP.

1. בלפטופ (Windows): `winget install FiloSottile.mkcert`, ואז `mkcert -install` (רשות אישורים פרטית שהמחשב סומך עליה).
2. תעודה לשם ולכתובת של השרת:
   `mkcert -cert-file poky.pem -key-file poky-key.pem <tailscale-name> <tailscale-ip> localhost`
3. מעתיקים את שני הקבצים לשרת, לתיקייה `certs/` (היא ב-`.gitignore`), ומגדירים ב-`.env`:
   `TLS_CERT=certs/poky.pem` ו-`TLS_KEY=certs/poky-key.pem`.
4. Restart לדשבורד, ונכנסים ב-`https://`.

את קובץ `rootCA-key.pem` של mkcert (בלפטופ) לא משתפים ולא מעתיקים לשום מקום: מי שמחזיק אותו יכול לזייף תעודות שהמחשב יסמוך עליהן.

## פעולות על תהליכים

בכרטיס התהליכים יש לכל Process של node או python כפתורי **Restart** ו**עצירה**, עם חלון אישור.

- רק תהליכים מ-`DETAIL_PROCESSES`. את הדשבורד עצמו ואת sshd אי אפשר לעצור מכאן.
- עצירה: SIGTERM, ואם התהליך לא נסגר תוך 5 שניות, SIGKILL.
- Restart: אותה פקודה מאותה תיקייה. הפלט של תהליכים שהופעלו מחדש נכתב ל-`~/poky-managed.log`.
- הגנת CSRF: פעולה מתקבלת רק ב-POST עם ה-Header `X-Poky-Action: 1`, ו-Origin של הדשבורד עצמו. אתר זר לא יכול לשלוח בקשה כזאת.

## API

`GET /api/status` מחזיר JSON עם כל הנתונים שהדשבורד מציג.

`POST /api/processes/<pid>/stop` ו-`POST /api/processes/<pid>/restart` (עם `X-Poky-Action: 1`).
