# celestial-relay

حافة نفق عكسي (reverse-tunnel edge) لموقع **https://celestial-bot.work.gd** — بديل مجاني دائم لحاوية Railway الميتة.

## الفكرة

سيرفر الإنتاج الحقيقي شغال على Google Colab، والـ VM ماعندوش IP عام ثابت ولا بورتات داخلة.
الخدمة دي بتقف على Render (خطة مجانية) وتستقبل الزوار على HTTPS، وبتوصّل الطلبات للـ VM
عبر نفق WebSocket خارجي (الـ VM هو اللي بيتصل — مفيش أي بورت مفتوح):

```
الزائر → celestial-bot.work.gd (DNSExit CNAME) → Render (الخدمة دي)
       → wss://.../__tunnel → Colab VM (gateway:9000 / api:3000 / trim:8190)
```

- `server.mjs` — بيشتغل على Render: توجيه HTTP حسب المسار + جسر TCP خام (`/__tcp/PORT`)
  + صفحة 503 بالعربي وقت غياب النفق + `/__status` (حالة) + `/__keepalive` (ping)
- `relay2_client.mjs` — بيشتغل على الـ VM: يتصل خروجًا بـ wss ويرد على الطلبات،
  بيعيد الاتصال تلقائيًا (backoff)، وبينج كل 45 ثانية — رسائل WebSocket بتتحسب
  traffic عند Render فالخدمة المجانية مش بتسبات أبدًا (مكتوب في docs رسميًا).

## النشر (مرة واحدة)

1. افتح https://dashboard.render.com/select-repo?type=blueprint وسجّل بحساب GitHub
2. اختار الريبو ده — Render هيقرا `render.yaml` تلقائيًا
3. عند سؤال `RELAY_SECRET` الصق السر المشترك (نفس قيمة `RELAY_SECRET` على الـ VM)
4. اضغط Deploy — الخدمة هتطلع على `https://celestial-relay-xxxx.onrender.com`
5. من Settings → Custom Domains ضيف `celestial-bot.work.gd` (مدعوم في الخطة المجانية)
   ووجّه CNAME الدومين عند مزود الـ DNS لرابط الخدمة

## الخطة المجانية — الحساب

- 750 ساعة/شهر والخدمة شغالة 24/7 = 744 ساعة كحد أقصى ✓
- الدومين المخصص + WebSocket + TLS تلقائي (Let's Encrypt) مدعومين في free ✓
- السبات بعد 15 دقيقة بدون traffic — مستحيل يحصل هنا (بينج كل 45 ثانية) ✓
