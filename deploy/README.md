# نشر سند كار

| الجزء | مكانه | الرابط |
|---|---|---|
| الـ API وقاعدة البيانات | VPS بنظام Ubuntu 24.04 | `https://<الدومين>/api/v1` |
| لوحة التحكم (Next.js) | Vercel | الدومين اللي تختاره في Vercel |
| تطبيق الجوال | المتاجر (EAS) | يتصل بالـ API |

على الـ VPS نستخدم PM2 لتشغيل الـ API، وNginx أمامه مع شهادة HTTPS مجانية من Let's Encrypt، وPostgreSQL على نفس السيرفر. المنافذ 4000 و5432 مغلقة بالجدار الناري، والمفتوح فقط 22 و80 و443.

---

## الجزء الأول: سيرفر الـ API

### المتطلبات
- VPS بنظام Ubuntu 24.04، وذاكرة 1GB على الأقل (2GB أفضل).
- طرفية السيرفر بحساب root، سواء من لوحة المزوّد أو عبر SSH. كل الأوامر أدناه تُكتب فيها.
- **في لوحة الدومين:** سجل **A** للدومين الرئيسي (`@`) يشير إلى IP السيرفر. انتظر حتى ينتشر، وتقدر تتأكد بالأمر `getent hosts <الدومين>`.

### الإعداد والنشر لأول مرة
```bash
git clone https://github.com/almoparmgshoGit/sanadcar-backend.git /root/sanadcar-backend
bash /root/sanadcar-backend/deploy/setup-server.sh <الدومين> <بريدك>
```
إذا كان الريبو خاصاً (Private)، بيطلب منك git اسم المستخدم وكلمة المرور. في خانة كلمة المرور حط **Personal Access Token** من GitHub، مو كلمة مرور الحساب. تسويه من GitHub: Settings → Developer settings → Fine-grained tokens، وتعطيه صلاحية قراءة Contents على هذا الريبو فقط. ولو تبي السيرفر يتذكره عشان ما يطلبه في كل تحديث، شغّل هذا الأمر قبل الـ clone:
```bash
git config --global credential.helper store
```
تنبيه: هذا يحفظ التوكن كنص عادي في `/root/.git-credentials`، ولا يقرأه إلا root.

سكربت الإعداد يسوي الآتي:
- يثبّت Node 24 وPostgreSQL وNginx وCertbot وPM2 وfail2ban، ويفعّل التحديثات الأمنية التلقائية.
- **يولّد كل الأسرار عشوائياً**: JWT وOTP_PEPPER وDATA_ENCRYPTION_KEY وكلمة مرور القاعدة، و«السر المشترك» مع لوحة التحكم.
- يصدر شهادة HTTPS، ويجدول نسخة احتياطية يومية.
- ينشر الـ API ويتأكد أنه شغال.

**في آخر المخرجات يطبع لك متغيرين تحتاجهم في Vercel** (`SANAD_API_URL` و`SANAD_EDGE_SECRET`). انسخهم. ولو احتجتهم بعدين:
```bash
cat /opt/sanad/shared/edge-secret
```

> ما اشتريت الدومين بعد؟ شغّل السكربت بدون دومين ولا بريد (`bash /root/sanadcar-backend/deploy/setup-server.sh`)، ويستخدم رابطاً مؤقتاً مثل `1-2-3-4.sslip.io`. لما تشتري الدومين أعد الأمر مع الدومين، والأسرار والقاعدة تبقى كما هي.

### إنشاء حساب المدير
```bash
nano /opt/sanad/shared/backend.env      # عبّئ ADMIN_EMAIL و ADMIN_NAME و ADMIN_PASSWORD (12 حرفاً على الأقل، حروف وأرقام). احفظ بـ Ctrl+O ثم Enter، واخرج بـ Ctrl+X
sudo -iu sanad bash -c 'cd /opt/sanad/current && npm run db:seed'
nano /opt/sanad/shared/backend.env      # احذف قيمة ADMIN_PASSWORD بعد النجاح
```

### ⚠️ احفظ مفتاح التشفير
`DATA_ENCRYPTION_KEY` في `/opt/sanad/shared/backend.env` يشفّر أرقام الآيبان. **إذا ضاع هذا المفتاح لا يمكن استرجاع الآيبانات.** احفظ نسخة منه خارج السيرفر، مثل مدير كلمات مرور.

### التحديثات بعد ذلك
بعد ما ترفع التعديلات على GitHub، اكتب في طرفية السيرفر:
```bash
sanad-deploy
```
يسحب آخر كود من GitHub، ويبني النسخة الجديدة بجانب الشغالة، ويأخذ نسخة احتياطية من القاعدة، ثم يطبّق الـ migrations ويبدّل للنسخة الجديدة. إذا فشلت أي خطوة قبل التبديل تبقى النسخة القديمة شغالة.

---

## الجزء الثاني: لوحة التحكم على Vercel

1. ارفع مجلد `sanad-admin` إلى مستودع GitHub خاص به (مثلاً `sanadcar-admin`).
2. في Vercel: **Add New → Project**، اختر المستودع. الإطار Next.js بيتعرّف عليه تلقائياً.
3. في **Environment Variables** أضف المتغيرين التاليين لبيئة Production:
   | المتغير | القيمة |
   |---|---|
   | `SANAD_API_URL` | `https://<دومين-الـAPI>/api/v1` |
   | `SANAD_EDGE_SECRET` | القيمة اللي طبعها سكربت الإعداد |
4. **Deploy**.
5. في **Settings → Functions → Function Region**، اختر أقرب منطقة لموقع الـ VPS، لأن كل صفحة في اللوحة تتصل بالـ API.
6. اربط دومين اللوحة من **Settings → Domains**.

**لماذا السر المشترك؟** Vercel ما يعطي عنوان IP ثابت لطلباته. فاللوحة ترسل للـ API عنوان IP الموظف الحقيقي ومعه هذا السر، وNginx ما يقبل العنوان إلا إذا كان السر صحيحاً. بدونه يُحسب كل الموظفين كأنهم من عنوان واحد، فيصير تحديد محاولات الدخول وسجلات المراجعة غير دقيقين. إذا تغيّر السر على السيرفر، حدّثه في Vercel وأعد النشر.

**حجم الصور:** Vercel يرفض أي طلب أكبر من 4.5MB، فاللوحة تصغّر الصور في المتصفح وتسمح برفع 4MB كحد أقصى.

---

## الجزء الثالث: تطبيق الجوال

حدّد رابط الـ API وقت البناء، في `eas.json` (داخل `env` لبروفايل production) أو في ملف `.env` داخل `sanad-car`:
```
EXPO_PUBLIC_API_URL=https://<دومين-الـAPI>/api/v1
```
⚠️ هذا الرابط يُثبَّت داخل التطبيق، فاستخدم الدومين النهائي قبل النشر في المتاجر وليس رابط sslip.io.

---

## رسائل التحقق (SMS) والدفع
- رسائل التحقق تُرسل عن طريق **Authentica**. مفتاح الربط يُدخَل من لوحة التحكم: **الإعدادات ← التحقق برسائل SMS**. هذه الصفحة متاحة للمدير الأعلى فقط، والمفتاح يُخزَّن مشفّراً ولا يُعرض بعد الحفظ.
  - خذ المفتاح من [portal.authentica.sa](https://portal.authentica.sa).
  - اضبط «طول الرمز» في اللوحة ليطابق طول الرمز في قالب Authentica (الافتراضي 4 أرقام).
  - زر «اختبار الاتصال» يتأكد من صلاحية المفتاح ويعرض الرصيد، بدون إرسال أي رسالة.
- إلى أن تُدخل المفتاح، شغّل «وضع التطوير» من نفس الصفحة: تُطبع الرموز في سجل السيرفر (`sudo -iu sanad pm2 logs sanad-api`) ولا تُرسل رسائل.
- الإعداد الحالي فيه `ALLOW_MOCK_PROVIDERS=true`، لأن بوابة الدفع مؤجلة.

## أوامر مفيدة على السيرفر
```bash
sudo -iu sanad pm2 status
sudo -iu sanad pm2 logs sanad-api --lines 100

# الرجوع لنسخة سابقة (لا يلغي migrations القاعدة)
ls /opt/sanad/releases
sudo -iu sanad bash -c 'ln -sfn /opt/sanad/releases/<النسخة> /opt/sanad/current && pm2 reload sanad-api'

# النسخ الاحتياطية في /var/backups/sanad (14 يوماً)
sudo /usr/local/bin/sanad-backup
sudo -u postgres pg_restore --clean --if-exists -d sanad /var/backups/sanad/db-<التاريخ>.dump
```
يُفضَّل نسخ `/var/backups/sanad` دورياً إلى خارج السيرفر.

## (اختياري) نقل البيانات الحالية من Neon
شغّل هذا على السيرفر **قبل** إنشاء حساب المدير، واستخدم رابط Neon المباشر (DIRECT_DATABASE_URL):
```bash
pg_dump -Fc --no-owner --no-acl "<رابط-Neon-المباشر>" > /tmp/neon.dump
sudo -u postgres pg_restore --clean --if-exists --no-owner --role=sanad -d sanad /tmp/neon.dump
rm /tmp/neon.dump
```
- إذا ظهر خطأ اختلاف الإصدار (server version mismatch)، ثبّت عميل PostgreSQL بنفس إصدار Neon من مستودع PGDG.
- بعد النقل، انقل `DATA_ENCRYPTION_KEY` من `backend/.env` المحلي إلى ملف السيرفر، وإلا ما تنقرأ الآيبانات المشفّرة.
- انقل الصور من `backend/uploads` إلى `/var/lib/sanad/uploads`.
