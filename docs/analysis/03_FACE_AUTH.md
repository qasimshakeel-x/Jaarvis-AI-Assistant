# 03. Face Auth

## Current status (2026-12-20 re-check)

- **F1 reset/enroll session bypass:** FIXED in code. `reset_handler` and `enroll_handler` (replace/append) require session; local origin required. `test_face_auth.py` covers these cases.
- **F3 fail-open:** CHANGED. `lock_active()` returns True on DB/status errors (fail-closed) and lock is active when enrolled. Face status endpoint currently reports enrolled+lock true.
- **F2/F4/F5 liveness/threshold/step-up:** STILL OPEN (not implemented in reviewed code). 
- **Not re-verified live:** actual camera matching quality / false accept-reject rates.


Files: `backend/bridge/face_auth.py`, `face_store.py`, `frontend/src/ui/FaceAuthGate.tsx`, `lib/camera.ts`

## Abhi kaise kaam karta hai (CODE-READ)

- OpenCV ka **YuNet** (detector) + **SFace** (recognizer) ONNX models, hash-verified download (ye achi baat hai).
- Enrollment: 8 frames, local SQLite mein 128-d vectors.
- Login: 3 frames, ~220 ms gap, cosine similarity >= `0.363`, 2/3 frames match hon.
- Session: random token, cookie `HttpOnly`, `SameSite=Strict`, 12 ghante, memory mein.
- Har page reload par dobara scan.

Ye bunyad theek hai. Masle neeche hain.

---

## F1. Endpoints par authentication nahi [P0, VERIFIED (purana), ABHI FIXED]
Purana audit tha. Current code mein `/face/reset` + `/face/enroll` (replace/append) session require karte hain; `test_face_auth.py` isko cover karta hai. **Face auth behavior/flow ko aur badla nahi gaya.**

## F2. Liveness (zinda insaan ka saboot) bilkul nahi [P1, CODE-READ]
- Phone par tumhari photo ya video dikhao to 3 frames mein match ho jata hai.
- Frames 220 ms ke gap par, JPEG, sirf 3: motion ka koi check nahi.
- SFace sirf "ye kaun hai" batata hai, "ye asli hai ya photo" nahi.

**Fix (free options)**
1. **Challenge-response:** random hukum ("baayen dekho", "palak jhapkao", "muskurao"). Tumhare paas `@mediapipe/tasks-vision` pehle se hai (hands ke liye), us ka Face Landmarker blink/head-turn nikal sakta hai. Backend challenge generate kare, frontend result frames ke saath bheje, backend frames mein pose change verify kare.
2. **Anti-spoof model:** Silent-Face-Anti-Spoofing (MiniFASNet, ONNX). Backend mein ek aur ONNX model.
3. Dono ka mel sab se behtar. Sirf (1) bhi photo attack rok deta hai, video replay nahi.

Honest baat: koi bhi software liveness 100% nahi hota. Ye "ghar ka lock" ka darja hai, bank ka nahi. Is liye **risky actions par step-up** rakho (F5).

## F3. Fail-open jagahen [P0, ABHI FAIL-CLOSED]
| Jagah | Kya hota hai |
|---|---|
| `lock_active()` DB/status exception | `True` -> locked (current) |
| `face_unavailable_status` (module load fail) | ab `authenticated: False` (current) |
| Profile empty | first-run me lock nahi; authenticated reset ab required hai |

Purana audit ka recommendation ab code mein hai (DB error par fail-closed). Emergency/offline CLI suggestion sirf design note hai; live behavior nahi badla gaya.

## F4. Recognition ki quality (ADVICE)
- Threshold `0.363` OpenCV ka sample default hai. **Apne chehre par naapo:** 50 asli login (alag roshni/time) aur 50 "doosra banda" -> FAR/FRR nikalo, phir threshold chuno.
- Enrollment mein roshni/zaviye ki variety zabardasti karwao (abhi sirf 8 frames, 5 minimum).
- Chhota face (`< 64px`) skip hota hai, theek. Blur/exposure check bhi lagao.
- `MAX` score lena (`max(scores)`) 2/3 rule ke saath theek hai, magar ek hi frame mein doosre bande ka chehra shamil ho to bhi owner dhoondhta hai. Behtar: sirf sab se bara chehra.
- Alternative models: InsightFace (ArcFace) zyada accurate, **lekin uske pretrained models ka license non-commercial research** hai. Agar ye project resume/job ya product ke liye hai to license padho. SFace Apache-2.0 hai, is liye safe.

## F5. Face "ek bar" ka darwaza hai, har kaam ka nahi
Abhi: ek scan = 12 ghante sab kuch. Taqatwar agent ke liye:
- **Step-up auth:** `run_command` (non-safe), `files delete`, `email send`, `code_task` se pehle 3-frame quick re-scan (ya screen click).
- Idle timeout (15 min camera/mic par koi activity nahi -> lock).
- "Lock jarvis" voice command.

## F6. Voice approval ka masla
Approval ke liye "ok/haan" koi bhi bol sakta hai (`Confirm.tsx`). Free speaker verification: SpeechBrain ECAPA-TDNN (`spkrec-ecapa-voxceleb`). 5-10 jumlay enroll, phir cosine score. Ye bhi spoof ho sakta hai (recording), is liye ise face ke **saath** use karo, jagah nahi.

## Tests jo likhne hain
```
reset/enroll(replace|append) without cookie        -> 401
DB error / cv2 missing + enrolled                  -> locked
printed photo / replayed phone video               -> reject (liveness)
2 chehre frame mein, owner chota                   -> reject ya bara chehra check
session expire (12h)                               -> 401
```
