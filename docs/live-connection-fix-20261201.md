# KQ Classroom Pro — إصلاح دورة حياة اتصال LiveKit (2026-12-01)

الفرع: `fix/livekit-connection-lifecycle-20261201` (من `9d71946`). لا تغيير في قاعدة البيانات، ولا في مفاتيح LiveKit، ولا في إعدادات Bunny.

## العَرَض
المدرّب لا يحافظ على اتصال ثابت بالبث، وتظهر رسالة `Client initiated disconnect` على الهاتف، مع VPN وبدونه.
`/api/live/diagnostics` ناجح: الخادم يصل إلى LiveKit والمفاتيح صحيحة. إذن المشكلة ليست في الخادم ولا في المفاتيح.

## السبب المثبت
`DisconnectReason.CLIENT_INITIATED` **لا يعني أن المستخدم ضغط «خروج»**. مكتبة `livekit-client` (2.19) تُصدره بنفسها في حالتين (مثبتتان باختبار يقرأ سلوك المكتبة الفعلي: `SDK contract` في `tests/live-connection.test.cjs`):

1. **عند أحداث دورة حياة الصفحة**: `pagehide` و`beforeunload` و`freeze`. Chrome على Android **يجمّد** التبويب عند قفل الشاشة أو الانتقال لتطبيق آخر، والمتصفحات المدمجة داخل التطبيقات تفعل ذلك بسرعة أكبر.
2. **عند إلغاء محاولة اتصال جارية** (هدم الـ Room أثناء الاتصال): وعد `connect()` يُرفض بـ `ConnectionError("Client initiated disconnect", Cancelled)`.

الكود القديم كان يخطئ في الحالتين:
- `studio/[id]/page.tsx` و`room/[id]/page.tsx` و`Breakout.tsx` كانت **تتجاهل كل `CLIENT_INITIATED`**. فإذا جمّد المتصفح الصفحة، يبقى المدرّب منقطعاً بلا أي إعادة اتصال ولا رسالة واضحة.
- رفض المحاولة الملغاة كان يصل إلى `onError` في `<LiveKitRoom>` ويُعرض كخطأ اتصال حقيقي: «خطأ في الاتصال بخادم البث: Client initiated disconnect».
- إعادة المحاولة كانت تتم بتغيير `key` في `<LiveKitRoom>` و`setTimeout` غير مُلغى: لا يوجد مالك واحد للاتصال، فيمكن أن تتداخل محاولتان، وأن يغيّر حدث متأخر من Room قديم حالة الاتصال الحالي.

**ما لم يُثبت بعد على هاتف المستخدم نفسه:** أيّ الحالتين حدثت عنده بالضبط (تجميد الصفحة أم إلغاء المحاولة). التشخيص الجديد من المتصفح (أدناه) يسجّل ذلك صراحة في سجلات Coolify عند أول تكرار.

## الإصلاح
| الملف | ما تغيّر |
|---|---|
| `src/lib/live-connection.ts` (جديد) | `LiveConnectionController`: مالك واحد لاتصال LiveKit. كل إغلاق مقصود (`leave` / `unmount` / `switch-room` / `end-class`) يُسجَّل على الـ Room **قبل** قطعه، فلا يُعاد ولا يُعرض. أي انقطاع آخر — ومنه `CLIENT_INITIATED` غير المطلوب — يُعاد بـ Token جديد، وتأخير متدرّج (1، 2، 4، 8… حتى 15 ث، ±25%، 6 محاولات)، ومحاولة واحدة فقط في كل لحظة، ورقم جيل يمنع أي حدث متأخر من Room قديم. تتوقف المحاولات والصفحة في الخلفية أو الجهاز بلا إنترنت، وتُستأنف عند العودة. تصنيف الفشل: `token` / `token-denied` / `signal` (WebSocket) / `webrtc` (ICE) / `page-lifecycle` / `unsupported` / `offline` / `duplicate` / `removed` / `ended`. |
| `src/components/live/useLiveConnection.tsx` (جديد) | ربط React: متحكّم واحد لكل جلسة، يمرّر `visibilitychange` و`pageshow`/`resume` و`online`/`offline`، ويوفّر الـ Room عبر `RoomContext` نفسه الذي يستخدمه `<LiveKitRoom>`، فتبقى كل مكونات LiveKit كما هي. |
| `src/app/live/studio/[id]/page.tsx` | يستخدم المتحكّم. الكاميرا/الميكروفون تُشغَّل بعد الاتصال، وأخطاؤها تُعرض كأخطاء أذونات وليس كانقطاع بث، وتُستعاد حالتها بعد إعادة الاتصال. `LIVE` يُسجَّل مرة واحدة فقط. إنهاء الحصة يُعلَم مسبقاً فلا يُعاد الاتصال بعده. أخطاء بدء/إنهاء الحصة (من API الأكاديمية) لم تعد تُعرض كفشل بث. |
| `src/app/live/room/[id]/page.tsx` | نفس المتحكّم للطلاب. غرفة الانتظار (202) و«المدرّب لم يتصل» (425) ما زالتا تُستطلعان. الدخول لغرفة فرعية يغلق اتصال الفصل عمداً (بلا إعادة)، والعودة تفتح اتصالاً جديداً بـ Token جديد. |
| `src/components/live/breakout/Breakout.tsx` | الغرف الفرعية للطلاب وزيارة المدرّب/المساعد تستخدم المتحكّم نفسه. |
| `src/components/live/LiveConnectionHelp.tsx` | شاشة الاتصال: المرحلة التي فشلت، العدّ التنازلي للمحاولة، زر «تشخيص الاتصال من جهازي»، وتنبيه المتصفحات المدمجة مع زر «فتح الصفحة في Chrome» (Android) أو إرشاد Safari (iPhone). لا ذكر لـ VPN. |
| `src/lib/live-client-diagnostics.ts` + `src/components/live/live-diagnostics-store.ts` (جديدان) | كشف المتصفح المدمج (Facebook, Instagram, Messenger, TikTok, Telegram, WhatsApp, WebView…)، فحص دعم WebRTC و`getUserMedia` والسياق الآمن، أذونات الكاميرا والميكروفون، سجل أحداث الاتصال في `sessionStorage` للتبويب فقط. كل نص يمرّ عبر `redact` (JWT، token=، secret، Bearer). |
| `src/app/api/live/diagnostics/client/route.ts` (جديد) | يستقبل تقرير المتصفح (بعد تسجيل الدخول، بحد معدّل لكل مستخدم) ويكتب **سطراً واحداً منقّحاً** في سجل الخادم: `[live-client-diag] …`. لا يخزّن شيئاً. |
| `src/app/live/error.tsx` + `src/app/global-error.tsx` (جديدان) | انظر القسم التالي. |
| `src/lib/rate-limit.ts` | قاعدة `liveClientDiagnostics`. |
| `ClassroomPro.tsx` / `ClassroomInteractions.tsx` | حذف `ConnectingScreen` و`WhenLiveConnected` (حلّت محلهما `ConnectionScreen` وحالة المتحكّم). |

## «This page couldn't load» — مشكلة منفصلة
هذه الجملة هي **شاشة الخطأ المدمجة في Next.js 16** (`next/dist/client/components/builtin/app-error.js`)، وتظهر عند استثناء غير معالج في الصفحة أو فشل تحميل ملفات JavaScript (`ChunkLoadError`) — غالباً بعد نشر إصدار جديد والصفحة مفتوحة، أو انقطاع التحميل. لا علاقة لها بـ LiveKit. لم يكن في المشروع `error.tsx` ولا `global-error.tsx`، فكانت هذه الشاشة تظهر.
الآن: `/live/error.tsx` يسمّي الخطأ بدقة (تحميل الموقع وليس البث) ويرسل ملاحظة منقّحة للتشخيص، و`global-error.tsx` يغطي باقي الموقع.

## كيف تقرأ تشخيص هاتف المستخدم
بعد النشر، اطلب من المدرّب الضغط على «تشخيص الاتصال من جهازي» عند الفشل، ثم ابحث في سجلات Coolify عن `[live-client-diag]`:
- `token-failed` → فشل الوصول لموقع الأكاديمية نفسه.
- `connect-failed` مع `kind: signal` → WebSocket إلى LiveKit لم يُفتح من هذه الشبكة.
- `connect-failed` مع `kind: webrtc` → WebSocket نجح، ICE/WebRTC فشل (TURN/UDP).
- `disconnected` مع `reason: CLIENT_INITIATED` و`intentional: null` → المتصفح أغلق الاتصال (تجميد/خلفية)، والآن يُعاد تلقائياً.
- `disconnected` مع `intentional: leave|unmount|end-class` → إغلاق مقصود من التطبيق، ليس عطلاً.
- `media-error` → الاتصال سليم، المشكلة إذن كاميرا/ميكروفون.
- `browser.inApp` / `browser.webview` → متصفح مدمج.

## ما لم يُختبر
- لم يُختبر على هاتف حقيقي ولا على خادم LiveKit حقيقي من هذا الجهاز. الاختبارات تستخدم Room وهمياً يحاكي سلوك `livekit-client` 2.19، إضافة إلى اختبار يتأكد من سلوك المكتبة الحقيقي نفسه.
- قبول مقترح قبل الدمج: مدرّب على Chrome Android يبدأ البث، يقفل الشاشة 30 ث ثم يعود ⇒ يعود الاتصال تلقائياً بلا رسالة «Client initiated disconnect»؛ نفس الشيء داخل متصفح مدمج (WhatsApp/Facebook) ⇒ يظهر تنبيه المتصفح المدمج وزر Chrome؛ فتح الاستوديو في تبويبين ⇒ رسالة «مفتوح في مكان آخر» بلا تبادل اتصالات بين التبويبين.
