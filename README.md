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

## כניסות לדשבורד

- כל כניסה מוצלחת נרשמת: מתי נכנסו, מתי היו פעילים לאחרונה, מכשיר ודפדפן (לפי ה-User-Agent) ומאיזו רשת (Tailscale, LAN, מקומי). השורה של המכשיר שממנו מסתכלים מסומנת "המכשיר הזה".
- כניסה חדשה נספרת אחרי `VISIT_GAP_MINUTES` דקות בלי פעילות (ברירת מחדל 30). נשמרות 30 הכניסות האחרונות בקובץ `~/.poky_dashboard_logins.json` (מחוץ לריפו, הרשאות 600; אפשר לשנות ב-`DASHBOARD_LOGIN_LOG`).
- שמות מכשירים מגיעים אוטומטית מ-MagicDNS של Tailscale (Reverse DNS לכתובת `100.100.100.100`): ה-IP מתורגם לשם שהמכשיר מקבל ב-Tailscale. התוצאה נשמרת שעה, והשם מופיע ברענון הבא. אם MagicDNS לא עונה, מוצג "Tailscale".
- כדי לדרוס שם אוטומטי, או לתת שם לכתובת LAN: `DEVICE_NAMES=<IP>=Laptop,<IP>=iPhone` ב-`.env` בלבד. השמות מופיעים גם בכניסות ה-SSH.
- ה-User-Agent נשלח מהדפדפן ואפשר לזייף אותו, אז הוא מידע עזר. ה-IP של Tailscale הוא הזיהוי האמין.

## HTTPS עם mkcert

אם מוגדרים `TLS_CERT` ו-`TLS_KEY` ב-`.env`, הדשבורד עולה ב-HTTPS. בלעדיהם, ב-HTTP.

1. בלפטופ (Windows): `winget install FiloSottile.mkcert`, ואז `mkcert -install` (רשות אישורים פרטית שהמחשב סומך עליה).
2. תעודה לשם ולכתובת של השרת:
   `mkcert -cert-file poky.pem -key-file poky-key.pem <tailscale-name> <tailscale-ip> localhost`
3. מעתיקים את שני הקבצים לשרת, לתיקייה `certs/` (היא ב-`.gitignore`), ומגדירים ב-`.env`:
   `TLS_CERT=certs/poky.pem` ו-`TLS_KEY=certs/poky-key.pem`.
4. Restart לדשבורד, ונכנסים ב-`https://`.

את קובץ `rootCA-key.pem` של mkcert (בלפטופ) לא משתפים ולא מעתיקים לשום מקום: מי שמחזיק אותו יכול לזייף תעודות שהמחשב יסמוך עליהן.

## שירותים עם PM2

PM2 מנהל את השירותים: מפעיל מחדש כשהם קורסים, שומר Logs ומחזיר אותם אחרי Restart לשרת.

```bash
npm install -g pm2
cd ~/projects/poky-monitor
pm2 start server.js --name poky-monitor --node-args="--env-file=.env"
pm2 save
```

בסקריפט ה-Boot (`~/.termux/boot/start-services.sh`) שורה אחת מחזירה את כל השירותים: `pm2 resurrect`.

בדשבורד, כרטיס "שירותים מנוהלים":

- לכל שירות: מצב, Port, זמן ריצה, קריסות וזיכרון, עם כפתורי הפעלה, עצירה, Restart ומחיקה (מחיקה מסירה מ-PM2 בלבד, הקבצים נשארים).
- טופס "הוספת שירות": אתר סטטי (Python http.server) או אפליקציית Node, מתיקייה בתוך `PROJECTS_DIR` (ברירת מחדל `~/projects`) ועל Port פנוי בין 1025 ל-65535.
- אפליקציית Node צריכה להאזין ל-`process.env.PORT` ול-`process.env.HOST`.
- שירותים חדשים מאזינים ל-`SERVICE_BIND` (ברירת מחדל: ה-`HOST` של הדשבורד, כלומר Tailscale בלבד).
- הגנות: שם, Port, תיקייה וקובץ נבדקים בשרת (אין יציאה מהתיקייה, גם לא דרך קיצור דרך), השרת מפעיל רק את pm2 עם רשימת ארגומנטים ובלי Shell, ואת הדשבורד עצמו (`poky-monitor`) אי אפשר לעצור או למחוק מכאן.

עורך קבצים: כפתור "עריכה" ליד כל שירות פותח את הקבצים שלו. בוחרים קובץ, עורכים ושומרים (Ctrl+S), ואפשר ליצור קובץ חדש. קובץ סטטי מתעדכן באתר מיד. שינוי בקוד של אפליקציית Node דורש Restart לשירות.

הגבלות העורך: רק בתוך `PROJECTS_DIR`, לא בתיקייה של הדשבורד עצמו, לא קבצים שמתחילים בנקודה (`.env`, `.git`), לא `node_modules`, `certs` או תעודות, רק קבצי טקסט ועד 200KB. השמירה כותבת לקובץ זמני ומחליפה, כך שקובץ לא נשאר חצי כתוב.

כרטיס "Ports פתוחים" סורק את השרת פעם בדקה (אנדרואיד חוסם netstat) ומציג לכל Port מי מאזין עליו, כשזה ידוע.

## Watch

כפתור "הפעלת Watch" מפעיל שירות מחדש אוטומטית בכל שמירה של קובץ. מתאים לזמן פיתוח.

- שירותי PM2 מסוג Node: PM2 עוקב אחרי התיקייה (בלי `node_modules`, `.git` ו-Logs). לאתר סטטי אין כפתור, כי שינויים מופיעים בו מיד גם בלי Watch.
- תהליכי node ידניים: הדשבורד מפעיל את התהליך מחדש עם `--watch` או בלי.
- `node --watch` מריץ את הסקריפט כתהליך ילד. הילד מסומן "מנוהל ע״י Watch" ואין לו כפתורים: עוצרים או מכבים דרך שורת ה-Watcher.

## סביבה (Environment)

תוכנה שהדשבורד מפעיל לא מקבלת את ההגדרות שלו, ובמיוחד לא את `DASHBOARD_PASSWORD`. Restart ו-Watch מפעילים תהליך עם הסביבה המקורית שלו (מ-`/proc/<pid>/environ`), ושירותי PM2 נוצרים בסביבה נקייה מהגדרות הדשבורד.

## פעולות על תהליכים

בכרטיס התהליכים יש לכל Process של node או python כפתורי **Restart** ו**עצירה**, עם חלון אישור.

- רק תהליכים מ-`DETAIL_PROCESSES`. את הדשבורד עצמו ואת sshd אי אפשר לעצור מכאן.
- עצירה: SIGTERM, ואם התהליך לא נסגר תוך 5 שניות, SIGKILL.
- Restart: אותה פקודה מאותה תיקייה. הפלט של תהליכים שהופעלו מחדש נכתב ל-`~/poky-managed.log`.
- הגנת CSRF: פעולה מתקבלת רק ב-POST עם ה-Header `X-Poky-Action: 1`, ו-Origin של הדשבורד עצמו. אתר זר לא יכול לשלוח בקשה כזאת.

## API

`GET /api/status` מחזיר JSON עם כל הנתונים שהדשבורד מציג.

`POST /api/processes/<pid>/stop` ו-`POST /api/processes/<pid>/restart` (עם `X-Poky-Action: 1`).
