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
- רשימת התחברויות ה-SSH צריכה ש-sshd ירוץ עם `-E $PREFIX/var/log/sshd.log`

## אבטחה

- `.env` לא עולה לגיטהאב (מופיע ב-`.gitignore`). שם נמצאים הסיסמה וההגדרות האמיתיות.
- הכניסה מוגנת ב-HTTP Basic Auth. ה-HTTP עצמו לא מוצפן, אז ניגשים דרך Tailscale (שמצפין את התעבורה) ולא פותחים את ה-Port לאינטרנט.

## API

`GET /api/status` מחזיר JSON עם כל הנתונים שהדשבורד מציג.
