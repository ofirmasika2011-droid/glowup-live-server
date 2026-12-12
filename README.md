# שרת המתנות של GlowUp Live

השרת מתחבר ללייב בטיקטוק לפי שם המשתמש, ושולח כל מתנה ללוח הבקרה באתר.
זה חיבור לא רשמי (הספרייה tiktok-live-connector). טיקטוק לא מאשרת אותו, והוא יכול להפסיק לעבוד כשטיקטוק משנה משהו.

## העלאה ל־Render (פעם אחת)

1. פותחים חשבון חינמי ב־github.com.
2. יוצרים מאגר חדש (New repository), למשל בשם glowup-live-server.
3. בדף המאגר: Add file ← Upload files, וגוררים את כל הקבצים מהתיקייה הזאת:
   server.js, package.json, package-lock.json, render.yaml, .gitignore, README.md
   לוחצים Commit changes.
4. פותחים חשבון חינמי ב־render.com (אפשר להתחבר עם GitHub).
5. New ← Web Service, בוחרים את המאגר glowup-live-server.
6. Render ימלא לבד את ההגדרות מ־render.yaml. אם הוא שואל:
   - Build Command: npm install
   - Start Command: npm start
   - Instance Type: Free
7. לוחצים Create Web Service ומחכים כמה דקות עד שכתוב Live.
8. מעתיקים את הכתובת של השרת, למשל https://glowup-live-server.onrender.com
9. באתר, בכרטיס "שידור", מדביקים אותה בשדה "כתובת השרת".

## בדיקה
פותחים בדפדפן את כתובת השרת עם /health בסוף. צריך להופיע {"ok":true,...}

## הגדרות לא חובה (Environment ב־Render)
- EULER_API_KEY: מפתח מ־eulerstream.com, אם החיבור נכשל בגלל מגבלת שימוש.
- MAX_ROOMS: כמה לייבים במקביל (ברירת מחדל 25).
