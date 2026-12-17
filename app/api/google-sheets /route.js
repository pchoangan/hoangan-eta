/**
 * ============================================================================
 * app/api/google-sheets/route.js  -  Proxy Next.js (App Router) -> GAS Web App
 * ============================================================================
 * Luồng:  Trình duyệt ──POST JSON──> /api/google-sheets ──POST text/plain──> GAS (/exec)
 *
 * Lý do dùng proxy:
 *  - Cùng origin với trang web -> không dính CORS/preflight.
 *  - URL GAS có thể giấu ở biến môi trường phía server (GAS_URL).
 *  - Kiểm tra action, giới hạn kích thước body, có timeout riêng.
 *
 * CẤU HÌNH (.env.local):
 *   GAS_URL=https://script.google.com/macros/s/XXXXXXXX/exec
 *   (không bắt buộc) NEXT_PUBLIC_GAS_URL=...  -> dùng làm fallback cho GAS_URL
 *
 * LƯU Ý: Next.js chỉ nhận tên file "route.js" (không phải "router.js").
 *        Sau khi sửa .env.local phải khởi động lại `npm run dev`.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic"; // Không cache kết quả

const GAS_URL = process.env.GAS_URL || process.env.NEXT_PUBLIC_GAS_URL || "https://script.google.com/macros/s/AKfycby7KBvp8wrenFcvFANQsOElX1JaOo13heVuGqXGiNFHjTe1zlFmNrW8rw-yUM5jOY-s/exec";
const TIMEOUT_MS = 24000; // Nhỏ hơn timeout 25 giây của client
const MAX_BODY_CHARS = 1_000_000; // ~1 MB

// Các action mà Code.gs hỗ trợ
const ALLOWED_ACTIONS = new Set(["login", "logout", "verify", "check", "getdata", "create", "update", "delete"]);

function json(payload, status = 200) {
  return Response.json(payload, { status, headers: { "Cache-Control": "no-store" } });
}

export async function POST(request) {
  if (!GAS_URL) {
    return json(
      { status: "error", message: "Máy chủ chưa cấu hình GAS_URL (.env.local). Hãy thêm rồi khởi động lại." },
      500
    );
  }

  // 1. Đọc và kiểm tra body
  let text;
  try {
    text = await request.text();
  } catch {
    return json({ status: "error", message: "Không đọc được nội dung yêu cầu." }, 400);
  }
  if (text.length > MAX_BODY_CHARS) {
    return json({ status: "error", message: "Yêu cầu quá lớn." }, 413);
  }

  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ status: "error", message: "Nội dung yêu cầu không phải JSON hợp lệ." }, 400);
  }

  const action = String(body?.action ?? "").trim().toLowerCase();
  if (!ALLOWED_ACTIONS.has(action)) {
    return json({ status: "error", message: `Action không hợp lệ: "${action}".` }, 400);
  }

  // 2. Chuyển tiếp tới GAS (text/plain để GAS không cần xử lý preflight)
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const upstream = await fetch(GAS_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: text,
      redirect: "follow", // GAS trả 302 sang script.googleusercontent.com, bắt buộc phải follow
      cache: "no-store",
      signal: controller.signal,
    });

    const raw = await upstream.text();
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return json(
        {
          status: "error",
          message: `GAS không trả về JSON (HTTP ${upstream.status}). Kiểm tra: đã Deploy phiên bản mới chưa, và quyền truy cập đặt là "Anyone".`,
        },
        502
      );
    }

    // GAS luôn trả JSON có trường "status" -> chuyển nguyên vẹn cho client
    return json(data, 200);
  } catch (err) {
    if (err?.name === "AbortError") {
      return json({ status: "error", message: `Google Sheets phản hồi quá chậm (> ${TIMEOUT_MS / 1000} giây).` }, 504);
    }
    return json({ status: "error", message: `Không kết nối được tới Google Apps Script: ${err?.message || err}` }, 502);
  } finally {
    clearTimeout(timer);
  }
}

// Mở trực tiếp trên trình duyệt (GET) để kiểm tra route đã chạy
export async function GET() {
  return json({
    status: "success",
    service: "google-sheets proxy",
    configured: Boolean(GAS_URL),
    message: "Gửi POST JSON { action, ... } tới đường dẫn này.",
  });
}
