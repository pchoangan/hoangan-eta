/**
 * ============================================================================
 * App.jsx - Ứng dụng quản lý dữ liệu Google Sheets (Next.js + Google Apps Script)
 * ============================================================================
 * LUỒNG DỮ LIỆU TỔNG QUAN:
 *   Trình duyệt ──POST──> /api/google-sheets (route Next.js, proxy) ──> GAS Web App ──> Google Sheets
 *        └── nếu route lỗi/không có ──POST text/plain──> URL GAS (NEXT_PUBLIC_GAS_URL, nếu có cấu hình)
 *
 * CHIẾN LƯỢC CACHE (stale-while-revalidate):
 *   1. Mở trang  -> đọc cache localStorage ("dataCache") -> hiện bảng NGAY, không loading.
 *   2. Song song -> tải ngầm dữ liệu mới nhất từ Sheet.
 *   3. So sánh "chữ ký" (signature) dữ liệu mới với lần trước:
 *        giống nhau -> bỏ qua, không render lại;  khác nhau -> cập nhật tức thời.
 *   4. Mọi thay đổi (thêm/sửa/xóa) được ghi lại vào cache (debounce 400ms).
 *   5. Quay lại tab sau > 60 giây cũng tự đồng bộ ngầm.
 *
 * "API GET": Code.gs yêu cầu token và chỉ nhận POST, nên lấy dữ liệu bằng
 *   POST { action: "getData", username, token } -> { status, header, inputType, data }.
 *
 * CÁC BẢN VÁ SO VỚI PHIÊN BẢN TRƯỚC:
 *   UI mobile : input date/time không tràn viền, field không giật khi "dirty", toast cố định,
 *               chạm dòng -> cuộn tới form (không bật bàn phím), bản đồ không chặn cuộn trang,
 *               100dvh cho trang đăng nhập, nút lưu nhanh to hơn, phân trang tiếng Việt.
 *   Logic     : chống thêm trùng (reset form sau khi thêm), chống dữ liệu đồng bộ cũ đè dữ liệu
 *               vừa lưu (bộ đếm mutation), cache không giữ trạng thái chưa lưu như đã lưu,
 *               kiểm tra ngày ngay trong form, hàng đợi lỗi gắn với người dùng, nhãn nút bản sao,
 *               bản nháp tự bỏ khi chọn dòng khác, popup bản đồ không đóng khi đồng bộ,
 *               Leaflet có SRI, bỏ effect trùng lặp trong RecordForm, bỏ CSS thừa.
 * ============================================================================
 */

/* ============================================================================
 * 1. CẤU HÌNH & HẰNG SỐ
 * ========================================================================== */
"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";

const API_ROUTE = "/api/google-sheets"; // Route proxy của Next.js
const GAS_URL = process.env.NEXT_PUBLIC_GAS_URL || "https://script.google.com/macros/s/AKfycby7KBvp8wrenFcvFANQsOElX1JaOo13heVuGqXGiNFHjTe1zlFmNrW8rw-yUM5jOY-s/exec"; // Để trống = không fallback gọi thẳng GAS
const REQUEST_TIMEOUT_MS = 25000; // Quá 25 giây thì hủy request
const PAGE_SIZE = 6; // Số dòng mỗi trang
const BACKGROUND_SYNC_MS = 60000; // Quay lại tab sau ngần này thì đồng bộ ngầm
const RESYNC_DELAY_MS = 1500; // Chờ bao lâu rồi đồng bộ lại nếu đang có thao tác ghi

const LS_ERRORS = "errorRowState"; // localStorage: hàng đợi bản ghi lỗi
const LS_AUTH = "authState"; // localStorage: phiên đăng nhập
const LS_DATA = "dataCache"; // localStorage: cache dữ liệu bảng
const LS_REMEMBER = "rememberedUser"; // localStorage: tên đăng nhập được ghi nhớ (Remember me)
const LS_LAST_USER = "lastUser"; // localStorage: người dùng đăng nhập gần nhất (để xóa hàng đợi lỗi khi đổi người)

const NONE_VALUE = "__NONE__"; // Giá trị đặc biệt của bộ lọc: "-none-" (ô trống)

const LEAFLET_CSS = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css";
const LEAFLET_JS = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.js";
// SRI (Subresource Integrity) của Leaflet 1.9.4. Nếu bản đồ báo lỗi tải, hãy đối chiếu lại với trang hướng dẫn của Leaflet.
const LEAFLET_CSS_SRI = "sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=";
const LEAFLET_JS_SRI = "sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=";
const DEFAULT_CENTER = [10.7769, 106.7009]; // TP.HCM

const SIMPLE_TYPES = ["text", "date", "number", "tel", "email", "time", "url", "datetime-local", "textarea", "location"];
const CHOICE_TYPES = ["select", "radio", "option"]; // Kiểu có danh sách lựa chọn
const AUTH_ERROR_CODES = ["UNAUTHORIZED", "TOKEN_EXPIRED"]; // Mã lỗi phiên từ Code.gs

/* ============================================================================
 * 2. HÀM TIỆN ÍCH THUẦN TÚY (không phụ thuộc React)
 * ========================================================================== */
const pad2 = (n) => String(n).padStart(2, "0");

/** Màn hình điện thoại (<= 768px) */
const isPhone = () => typeof window !== "undefined" && window.matchMedia("(max-width: 768px)").matches;
/** Thiết bị cảm ứng (ngón tay) */
const isTouch = () => typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;

/** Bỏ dấu * ở cuối tiêu đề cột: "Tên*" -> "Tên" */
const cleanLabel = (h) => String(h ?? "").replace(/\*+\s*$/, "").trim();

/** Tách chuỗi nhiều giá trị: "A,B" -> ["A","B"] */
const splitMulti = (v) => String(v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

/** Phân tích chuỗi inputType: "select:A,B" -> { type: "select", options: ["A","B"] } */
function parseInputType(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return { type: "text", options: [] };
  const colon = s.indexOf(":");
  const kind = (colon >= 0 ? s.slice(0, colon) : s).trim().toLowerCase();
  const rest = colon >= 0 ? s.slice(colon + 1) : "";
  if (CHOICE_TYPES.includes(kind)) return { type: kind, options: splitMulti(rest) };
  return { type: SIMPLE_TYPES.includes(kind) ? kind : "text", options: [] };
}

/** Dựng danh sách cột (schema) từ header + inputType do GAS trả về */
function buildColumns(header = [], inputType = []) {
  return header.map((h, index) => {
    const { type, options } = parseInputType(inputType[index]);
    return { index, raw: String(h ?? ""), label: cleanLabel(h), required: index > 0 && /\*\s*$/.test(String(h ?? "")), type, options };
  });
}

/* ---------- Ngày giờ ---------- */
/** yyyy-mm-dd (input date) -> dd/mm/yyyy (Sheet) */
function isoToDmy(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso ?? "").trim());
  return m ? `${m[3]}/${m[2]}/${m[1]}` : "";
}

/** dd/mm/yyyy (Sheet) -> yyyy-mm-dd (input date). Không hợp lệ -> "" */
function dmyToIso(dmy) {
  const s = String(dmy ?? "").trim();
  if (!s) return "";

  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (iso) {
    const year = Number(iso[1]);
    const month = Number(iso[2]);
    const day = Number(iso[3]);
    const date = new Date(year, month - 1, day);
    if (
      date.getFullYear() === year &&
      date.getMonth() === month - 1 &&
      date.getDate() === day
    ) return s;
    return "";
  }

  const dmyMatch = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (!dmyMatch) return "";

  const day = Number(dmyMatch[1]);
  const month = Number(dmyMatch[2]);
  const year = Number(dmyMatch[3]);
  const date = new Date(year, month - 1, day);
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) return "";

  return `${dmyMatch[3]}-${pad2(month)}-${pad2(day)}`;
}

/** Chuẩn hóa mọi dạng ngày (ISO từ Sheets, dd/mm/yyyy...) về dd/mm/yyyy */
function toDmy(v) {
  const s = String(v ?? "").trim();
  if (!s) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return isoToDmy(s);
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()}`;
  }
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  return m ? `${pad2(m[1])}/${pad2(m[2])}/${m[3]}` : s;
}

/** Chuẩn hóa giá trị cell theo kiểu cột (Sheets hay trả Date dạng ISO). Chạy lại nhiều lần vẫn cho cùng kết quả */
function normalizeCell(value, type) {
  const s = value === null || value === undefined ? "" : String(value);
  const isIsoFull = /^\d{4}-\d{2}-\d{2}T/.test(s);
  if (type === "date") return toDmy(s);
  if (type === "time" && isIsoFull) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? s : `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  if (type === "datetime-local" && isIsoFull) {
    if (/Z$|[+-]\d{2}:\d{2}$/.test(s)) {
      const d = new Date(s);
      if (!Number.isNaN(d.getTime()))
        return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    }
    return s.slice(0, 16);
  }
  return s;
}

/* ---------- Tọa độ & bản đồ ---------- */
const toPoint = (lat, lng) => {
  const la = Number(lat), ln = Number(lng);
  return Number.isFinite(la) && Number.isFinite(ln) && Math.abs(la) <= 90 && Math.abs(ln) <= 180 ? { lat: la, lng: ln } : null;
};

// Số (độ [phút] [giây]) + ký hiệu hướng. Ví dụ: 10.7769° B | 10°46'37"N
const DIR_RE = /(\d+(?:[.,]\d+)?)\s*[°º]?\s*(?:(\d+(?:[.,]\d+)?)\s*['′’]\s*)?(?:(\d+(?:[.,]\d+)?)\s*(?:["″”]|''|′′)\s*)?([BNSĐTEWbnsđtew])(?![A-Za-zÀ-ỹ])/g;

/**
 * Nhận diện tọa độ từ nhiều định dạng, trả { lat, lng } hoặc null:
 *  - Link Google/Apple Maps (@lat,lng | !3d..!4d.. | ?ll= | ?q= ...)
 *  - "lat, lng"
 *  - Tọa độ có hướng: B/N/S/Đ/T/E/W.
 *    Lưu ý "N": nếu chuỗi dùng ký hiệu tiếng Việt (B/Đ/T) thì N = Nam (âm), ngược lại N = North (dương).
 */
function parseLocation(input) {
  let text = String(input ?? "").trim();
  if (!text) return null;
  try { text = decodeURIComponent(text); } catch { /* giữ nguyên */ }
  if (/^https?:\/\//i.test(text)) {
    const pats = [
      /@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/,
      /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/,
      /[?&](?:ll|q|query|coordinate|sll|center|daddr|destination)=(-?\d+(?:\.\d+)?)[,\s+]+(-?\d+(?:\.\d+)?)/,
    ];
    for (const re of pats) {
      const m = re.exec(text);
      if (m) { const p = toPoint(m[1], m[2]); if (p) return p; }
    }
    return null;
  }
  const items = [...text.matchAll(DIR_RE)].map((m) => {
    const num = (x) => Number(String(x ?? "0").replace(",", "."));
    return { value: num(m[1]) + num(m[2]) / 60 + num(m[3]) / 3600, letter: m[4].toUpperCase() };
  });
  if (items.length >= 2) {
    const viet = items.some((i) => ["B", "Đ", "T"].includes(i.letter));
    const sign = (l) => (["S", "W", "T"].includes(l) || (l === "N" && viet) ? -1 : 1);
    const lat = items.find((i) => ["B", "N", "S"].includes(i.letter));
    const lng = items.find((i) => ["Đ", "T", "E", "W"].includes(i.letter));
    if (lat && lng) return toPoint(lat.value * sign(lat.letter), lng.value * sign(lng.letter));
  }
  const m = /^\(?\s*(-?\d+(?:\.\d+)?)\s*[,;\s]\s*(-?\d+(?:\.\d+)?)\s*\)?$/.exec(text);
  return m ? toPoint(m[1], m[2]) : null;
}

const formatLatLng = (p) => `${p.lat.toFixed(6)}, ${p.lng.toFixed(6)}`;
const appleMapsUrl = (p, name) => `https://maps.apple.com/?ll=${p.lat},${p.lng}&q=${encodeURIComponent(name || "Vị trí")}`;
const googleMapsUrl = (p) => `https://www.google.com/maps?q=${p.lat},${p.lng}`;

/** Chuẩn hóa URL an toàn cho thẻ <a> */
function toSafeHttpUrl(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) return s;
  if (/^[\w.-]+\.[a-z]{2,}(?:\/.*)?$/i.test(s)) return `https://${s}`;
  return null;
}

/** Dịch lỗi định vị GPS sang thông báo tiếng Việt dễ hiểu */
function gpsErrorMessage(err, inIframe) {
  const msg = String(err?.message || "");
  if (err?.code === 1 || /permission|policy|denied/i.test(msg)) {
    return inIframe
      ? "Bị chặn quyền vị trí: ứng dụng đang chạy trong iFrame. Hãy mở ứng dụng ở tab riêng hoặc thêm allow=\"geolocation\" cho iFrame."
      : "Bạn đã chặn quyền vị trí. Hãy cho phép trong cài đặt trình duyệt/trang web rồi thử lại.";
  }
  if (err?.code === 2) return "Không xác định được vị trí (tín hiệu GPS/mạng yếu). Hãy thử lại ở nơi thoáng hơn.";
  if (err?.code === 3) return "Hết thời gian chờ định vị (15 giây). Hãy thử lại.";
  return `Không lấy được vị trí: ${msg || "lỗi không xác định"}`;
}

/* ---------- Bản ghi, lọc, đồng bộ ---------- */
const makeTempId = () => `NEW_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const isTempId = (id) => String(id).startsWith("NEW_");

/** cells (mảng) -> object { "Tên tiêu đề gốc": giá trị } đúng như Code.gs mong đợi (bỏ cột ID) */
function cellsToData(columns, cells) {
  const data = {};
  columns.forEach((c) => { if (c.index > 0) data[c.raw] = cells[c.index] ?? ""; });
  return data;
}

/** Chuyển các dòng thô (từ GAS hoặc từ cache) thành bản ghi { id, cells, status } */
function rowsToRecords(rows, columns) {
  return (Array.isArray(rows) ? rows : [])
    .map((row) => {
      const cells = columns.map((c, i) => (i === 0 ? String(row?.[0] ?? "").trim() : normalizeCell(row?.[i], c.type)));
      return { id: cells[0], cells, status: "ok" };
    })
    .filter((r) => r.id);
}

/** "Chữ ký" của một snapshot dữ liệu: dùng để biết dữ liệu mới có khác dữ liệu đang hiển thị không */
const snapshotSig = (header, inputType, records) =>
  JSON.stringify([header, inputType, records.map((r) => r.cells)]);

/**
 * Lọc theo ô tìm kiếm toàn cục + bộ lọc từng cột.
 * filters = { [chỉ số cột]: giá trị chọn }, "" = tất cả, NONE_VALUE = ô trống.
 */
function filterRecords(records, columns, search, filters) {
  const q = search.trim().toLowerCase();
  const active = Object.entries(filters).filter(([, v]) => v);
  if (!q && active.length === 0) return records; // Không lọc -> giữ nguyên tham chiếu, tiết kiệm render
  return records.filter((r) => {
    if (q && !r.cells.slice(1).some((v) => String(v).toLowerCase().includes(q))) return false;
    return active.every(([idx, want]) => {
      const col = columns[Number(idx)];
      const vals = col?.type === "option" ? splitMulti(r.cells[idx]) : [String(r.cells[idx] ?? "").trim()].filter(Boolean);
      return want === NONE_VALUE ? vals.length === 0 : vals.includes(want);
    });
  });
}

/** Ghép hàng đợi lỗi (localStorage) lên dữ liệu server; trả { records, errors } (bỏ lỗi của dòng không còn tồn tại) */
function applyErrors(serverRecords, errors, columns) {
  const map = new Map(serverRecords.map((r) => [r.id, r]));
  const extra = [];
  const kept = [];
  errors.forEach((e) => {
    const cells = columns.map((_, i) => String(e.cells?.[i] ?? ""));
    if (e.action === "create") {
      extra.push({ id: e.id, cells, status: "error" });
      kept.push(e);
    } else if (map.has(e.id)) {
      const base = map.get(e.id);
      map.set(e.id, e.action === "update" ? { ...base, cells, status: "error" } : { ...base, status: "error" });
      kept.push(e);
    }
  });
  return { records: [...serverRecords.map((r) => map.get(r.id)), ...extra], errors: kept };
}

/* ---------- localStorage / sessionStorage an toàn ---------- */
const getStore = (store) => (store === "session" ? window.sessionStorage : window.localStorage);

/** Đọc JSON từ storage ("local" mặc định, hoặc "session"); lỗi -> trả fallback */
function lsGet(key, fallback, store = "local") {
  try { const raw = getStore(store).getItem(key); return raw ? JSON.parse(raw) : fallback; } catch { return fallback; }
}

/** Ghi JSON vào storage; value = null thì xóa khóa */
function lsSet(key, value, store = "local") {
  try { if (value === null) getStore(store).removeItem(key); else getStore(store).setItem(key, JSON.stringify(value)); } catch { /* đầy bộ nhớ -> bỏ qua */ }
}

/* ============================================================================
 * 3. GỌI API
 * ========================================================================== */
/** fetch có timeout (AbortController) và luôn trả về JSON; ném lỗi nếu không phải JSON */
async function fetchJsonWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* không phải JSON */ }
    if (!json) throw new Error(`Phản hồi không phải JSON (HTTP ${res.status}).`);
    if (!res.ok && !json.status) throw new Error(`Lỗi HTTP ${res.status}.`);
    return json;
  } catch (err) {
    if (err?.name === "AbortError") {
      const e = new Error(`Hết thời gian chờ ${timeoutMs / 1000} giây. Kiểm tra mạng rồi thử lại.`);
      e.isTimeout = true;
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Gửi 1 request POST: ưu tiên route Next.js, lỗi thì fallback gọi thẳng GAS (nếu có cấu hình GAS_URL).
 * - Gọi thẳng GAS dùng "text/plain" để trình duyệt không gửi preflight (tránh lỗi CORS).
 * - Không fallback khi "create" bị timeout (có thể đã ghi thành công -> tránh tạo trùng).
 */
async function callApi(body) {
  const payload = JSON.stringify(body);
  try {
    return await fetchJsonWithTimeout(API_ROUTE, { method: "POST", headers: { "Content-Type": "application/json" }, body: payload });
  } catch (routeErr) {
    if (!GAS_URL || (routeErr.isTimeout && body.action === "create")) throw routeErr;
    return await fetchJsonWithTimeout(GAS_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: payload,
      redirect: "follow",
    });
  }
}

/** Kiểm tra phản hồi: status !== "success" thì ném lỗi kèm mã code */
function assertSuccess(res) {
  if (!res || res.status !== "success") {
    const err = new Error(res?.message || "Lỗi không xác định từ máy chủ.");
    err.code = res?.code;
    throw err;
  }
  return res;
}

const isAuthError = (err) => AUTH_ERROR_CODES.includes(err?.code);

const apiLogin = async (username, password) => assertSuccess(await callApi({ action: "login", username, password })).auth;
const apiLogout = (auth) => callApi({ action: "logout", username: auth.username, token: auth.token }).catch(() => null);
const apiGetData = async (auth) => assertSuccess(await callApi({ action: "getData", username: auth.username, token: auth.token }));
const apiMutate = async (auth, action, id, data) =>
  assertSuccess(await callApi({ action, id, data, username: auth.username, token: auth.token }));

/* ============================================================================
 * 4. DataTable - bảng dữ liệu, tìm kiếm, lọc cột, phân trang
 * ========================================================================== */
/** Hiển thị 1 ô theo kiểu cột (date, location, url, option...) */
function renderCell(col, value, recordLabel) {
  const v = String(value ?? "");
  if (!v) return "";
  switch (col.type) {
    case "date":
      return toDmy(v);
    case "datetime-local":
      return v.replace("T", " ");
    case "location": {
      const p = parseLocation(v);
      if (!p) return v;
      return (
        <span className="map-links-group">
          <a className="map-link" href={appleMapsUrl(p, recordLabel)} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>Apple Maps</a>
          <a className="map-link" href={googleMapsUrl(p)} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>Google Maps</a>
        </span>
      );
    }
    case "url": {
      const safeHref = toSafeHttpUrl(v);
      if (!safeHref) return v;
      return <a className="map-link" href={safeHref} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>{v}</a>;
    }
    case "email":
      return <a className="map-link" href={`mailto:${v}`} onClick={(e) => e.stopPropagation()}>{v}</a>;
    case "tel":
      return <a className="map-link" href={`tel:${v}`} onClick={(e) => e.stopPropagation()}>{v}</a>;
    default:
      return v;
  }
}

function DataTable({ columns, records, search, onSearch, filters, onFilters, showAll, onShowAll, selectedId, onSelect, loading }) {
  const visibleCols = columns.slice(1); // Cột 0 (ID) bị ẩn
  const filterCols = visibleCols.filter((c) => CHOICE_TYPES.includes(c.type) && c.options.length > 0);
  const [filterOpen, setFilterOpen] = useState(false);
  const [page, setPage] = useState(0);
  const totalPages = showAll ? 1 : Math.max(1, Math.ceil(records.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const pageRows = showAll ? records : records.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);
  const activeCount = Object.values(filters).filter(Boolean).length; // Số cột đang lọc

  // Đồng bộ state page nếu tổng số trang giảm
  useEffect(() => {
    if (page > totalPages - 1) setPage(Math.max(0, totalPages - 1));
  }, [page, totalPages]);

  // Đổi tìm kiếm/bộ lọc -> về trang đầu
  useEffect(() => { setPage(0); }, [search, filters, showAll]);

  // Chọn dòng từ nơi khác (bản đồ, danh sách lỗi) -> nhảy tới trang chứa dòng đó
  useEffect(() => {
    if (!selectedId || showAll) return;
    const idx = records.findIndex((r) => r.id === selectedId);
    if (idx >= 0) setPage(Math.floor(idx / PAGE_SIZE));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  return (
    <div>
      <div className="toolbar">
        <div className="search-bar">
          <input type="text" placeholder="Tìm kiếm trong tất cả các cột..." value={search} onChange={(e) => onSearch(e.target.value)} />
          {filterCols.length > 0 && (
            <button type="button" className={"btn-filter-toggle" + (filterOpen ? " active" : "")} onClick={() => setFilterOpen((o) => !o)}>
              {filterOpen ? "Ẩn bộ lọc" : "Hiện bộ lọc"}
              {activeCount > 0 && <span className="filter-badge">{activeCount}</span>}
            </button>
          )}
        </div>
        <label className="show-all-records">
          <input type="checkbox" checked={showAll} onChange={(e) => onShowAll(e.target.checked)} /> Hiển thị tất cả bản ghi
        </label>
        <span className="count">{pageRows.length}/{records.length} bản ghi</span>
      </div>

      {filterOpen && filterCols.length > 0 && (
        <div className="col-filter-panel">
          <div className="col-filter-grid">
            {filterCols.map((c) => (
              <div key={c.index} className="col-filter-item">
                <label htmlFor={`flt_${c.index}`}>{c.label}</label>
                <select id={`flt_${c.index}`} value={filters[c.index] || ""} onChange={(e) => onFilters({ ...filters, [c.index]: e.target.value })}>
                  <option value="">-- Tất cả --</option>
                  <option value={NONE_VALUE}>-none-</option>
                  {c.options.map((o) => <option key={o} value={o}>{o}</option>)}
                </select>
              </div>
            ))}
          </div>
          {activeCount > 0 && (
            <div className="form-footer-clear">
              <button type="button" className="btn-ghost" onClick={() => onFilters({})}>Xóa bộ lọc</button>
            </div>
          )}
        </div>
      )}

      <div className={"wrap" + (loading ? " busy" : "")}>
        <table>
          <thead>
            <tr>{visibleCols.map((c) => <th key={c.index}>{c.label}</th>)}</tr>
          </thead>
          <tbody>
            {pageRows.map((r) => (
              <tr
                key={r.id}
                tabIndex={0}
                className={(r.id === selectedId ? "selected " : "") + (r.status === "error" ? "err " : "") + (r.status === "pending" ? "pending" : "")}
                onClick={() => onSelect(r.id)}
                onKeyDown={(e) => { if (e.key === "Enter" && e.target === e.currentTarget) onSelect(r.id); }}
              >
                {visibleCols.map((c) => <td key={c.index}><div className="cell">{renderCell(c, r.cells[c.index], r.cells[1])}</div></td>)}
              </tr>
            ))}
            {pageRows.length === 0 && (
              <tr><td colSpan={Math.max(1, visibleCols.length)} style={{ textAlign: "center", color: "#6b7280" }}>{loading ? "Đang tải dữ liệu..." : "Không có bản ghi phù hợp."}</td></tr>
            )}
          </tbody>
        </table>
      </div>

      {!showAll && (
        <div className="pager">
          <button type="button" disabled={safePage === 0} onClick={() => setPage(0)}>Đầu</button>
          <button type="button" disabled={safePage === 0} onClick={() => setPage(safePage - 1)}>Trước</button>
          <span className="count">Trang {safePage + 1}/{totalPages}</span>
          <button type="button" disabled={safePage >= totalPages - 1} onClick={() => setPage(safePage + 1)}>Sau</button>
          <button type="button" disabled={safePage >= totalPages - 1} onClick={() => setPage(totalPages - 1)}>Cuối</button>
        </div>
      )}
    </div>
  );
}

/* ============================================================================
 * 5. RecordForm - form động sinh từ header + inputType
 * ========================================================================== */
function RecordForm({ columns, record, onSave, onDelete, onNew, onCopy }) {
  const fieldCols = columns.slice(1);
  const colSig = useMemo(() => columns.map((c) => `${c.index}:${c.type}`).join("|"), [columns]);
  const emptyCells = useMemo(() => columns.map(() => ""), [columns]);
  const original = record ? record.cells : emptyCells; // Bản gốc để so sánh trường đã chỉnh sửa
  const recordKey = `${record?.id ?? "__NEW__"}::${colSig}`;
  const [values, setValues] = useState(() => (record ? record.cells.slice() : emptyCells));
  const [errors, setErrors] = useState({});
  const [gps, setGps] = useState({});
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [prevKey, setPrevKey] = useState(recordKey);

  // Đổi bản ghi đang chọn hoặc đổi cấu trúc cột -> nạp lại form ngay trong lúc render
  // (tránh chớp nút quick-action 1 frame; thay thế cho useEffect trùng lặp trước đây)
  if (recordKey !== prevKey) {
    setPrevKey(recordKey);
    setValues(record ? record.cells.slice() : emptyCells);
    setErrors({});
    setGps({});
    setConfirmDelete(false);
  }

  const busy = record?.status === "pending";

  const setVal = (i, v) => {
    setValues((vs) => vs.map((x, k) => (k === i ? v : x)));
    setErrors((es) => (es[i] ? { ...es, [i]: undefined } : es));
  };

  /** Kiểm tra 1 trường: bắt buộc + ngày hợp lệ + tọa độ hợp lệ */
  const checkField = (col, val) => {
    const s = String(val ?? "").trim();
    if (col.required && !s) return "Trường này bắt buộc nhập.";
    if (col.type === "date" && s && !dmyToIso(s)) return "Ngày không hợp lệ (cần dd/mm/yyyy). Hãy chọn lại ngày.";
    if (col.type === "location" && s && !parseLocation(s)) return "Không nhận diện được tọa độ.";
    return "";
  };

  const validateAll = (cells) => {
    const errs = {};
    fieldCols.forEach((c) => { const e = checkField(c, cells[c.index]); if (e) errs[c.index] = e; });
    setErrors(errs);
    return Object.keys(errs).length === 0;
  };

  const submit = (e) => {
    e.preventDefault();
    if (!validateAll(values)) return;
    onSave(values, record);
  };

  /** Lưu nhanh riêng 1 trường: giữ nguyên các trường khác như bản gốc */
  const quickSave = (col) => {
    const err = checkField(col, values[col.index]);
    if (err) { setErrors((es) => ({ ...es, [col.index]: err })); return; }
    const next = original.slice();
    next[col.index] = values[col.index];
    onSave(next, record);
  };

  /** Lấy vị trí GPS hiện tại cho cột location i */
  const requestGps = (i) => {
    let inIframe = false;
    try { inIframe = window.self !== window.top; } catch { inIframe = true; }
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      setGps((g) => ({ ...g, [i]: { error: "Trình duyệt không hỗ trợ định vị." } }));
      return;
    }
    if (window.isSecureContext === false) {
      setGps((g) => ({ ...g, [i]: { error: "Định vị chỉ hoạt động trên HTTPS hoặc localhost." } }));
      return;
    }
    setGps((g) => ({ ...g, [i]: { loading: true } }));
    navigator.geolocation.getCurrentPosition(
      (pos) => { setVal(i, formatLatLng({ lat: pos.coords.latitude, lng: pos.coords.longitude })); setGps((g) => ({ ...g, [i]: {} })); },
      (err) => setGps((g) => ({ ...g, [i]: { error: gpsErrorMessage(err, inIframe) } })),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
    );
  };

  /** Sinh control phù hợp với kiểu cột */
  const renderControl = (col) => {
    const i = col.index;
    const v = values[i] ?? "";
    const id = `f_${i}`;
    switch (col.type) {
      case "textarea":
        return <textarea id={id} rows={3} value={v} onChange={(e) => setVal(i, e.target.value)} />;
      case "date":
        return (
          <input
            id={id}
            type="date"
            value={dmyToIso(v)}
            onChange={(e) => setVal(i, isoToDmy(e.target.value))}
          />
        );
      case "select":
        return (
          <select id={id} value={v} onChange={(e) => setVal(i, e.target.value)}>
            <option value="">-- Chọn --</option>
            {col.options.map((o) => <option key={o} value={o}>{o}</option>)}
          </select>
        );
      case "radio":
        return (
          <div>
            {col.options.map((o) => (
              <label key={o} className="chip">
                <input type="radio" name={id} checked={v === o} onChange={() => setVal(i, o)} /> {o}
              </label>
            ))}
          </div>
        );
      case "option": {
        const picked = splitMulti(v);
        return (
          <div>
            {col.options.map((o) => (
              <label key={o} className="chip">
                <input
                  type="checkbox"
                  checked={picked.includes(o)}
                  onChange={() => {
                    const next = picked.includes(o) ? picked.filter((x) => x !== o) : [...picked, o];
                    setVal(i, col.options.filter((x) => next.includes(x)).join(","));
                  }}
                />{" "}
                {o}
              </label>
            ))}
          </div>
        );
      }
      case "location": {
        const p = parseLocation(v);
        const g = gps[i] || {};
        return (
          <div>
            <input
              id={id}
              type="text"
              value={v}
              placeholder="lat, lng • 10.77 B, 106.70 Đ • link Google/Apple Maps"
              onChange={(e) => setVal(i, e.target.value)}
              onPaste={(e) => {
                const pt = parseLocation(e.clipboardData.getData("text"));
                if (pt) { e.preventDefault(); setVal(i, formatLatLng(pt)); }
              }}
              onBlur={() => { if (p) setVal(i, formatLatLng(p)); }}
            />
            <div className="field-hint">Link rút gọn (maps.app.goo.gl) không đọc được. Hãy dán link đầy đủ hoặc tọa độ.</div>
            <div className="loc-actions">
              <button type="button" className="btn-loc" disabled={g.loading} onClick={() => requestGps(i)}>
                {g.loading ? "Đang định vị..." : "📍 Lấy vị trí hiện tại"}
              </button>
              {v && <button type="button" className="btn-loc-clear" onClick={() => setVal(i, "")}>Xóa vị trí</button>}
              {p && (
                <span className="map-links-group">
                  <a className="map-link" href={appleMapsUrl(p, values[1])} target="_blank" rel="noopener noreferrer">Apple Maps</a>
                  <a className="map-link" href={googleMapsUrl(p)} target="_blank" rel="noopener noreferrer">Google Maps</a>
                </span>
              )}
            </div>
            {g.error && <div className="field-err">{g.error}</div>}
          </div>
        );
      }
      default:
        return <input id={id} type={col.type} value={v} onChange={(e) => setVal(i, e.target.value)} />;
    }
  };

  const isDraft = record && isTempId(record.id);
  const submitLabel = !record ? "Thêm mới" : isDraft ? "Lưu bản sao" : "Cập nhật";

  return (
    <form onSubmit={submit} noValidate>
      <h2>{record ? (isDraft ? "Bản ghi sao chép" : "Sửa bản ghi") : "Thêm bản ghi mới"}</h2>
      <div className="form-header-id">{record && !isDraft ? `ID: ${record.id}` : "Bản ghi mới (ID tự sinh khi lưu)"}</div>
      {fieldCols.map((col) => {
        const dirty = (values[col.index] ?? "") !== (original[col.index] ?? "");
        const err = errors[col.index];
        const isGroup = col.type === "radio" || col.type === "option";
        const actions = dirty && (
          <span className="field-quick-actions">
            {record && <button type="button" className="btn-quick-save" disabled={busy} onClick={() => quickSave(col)}>✓ Lưu</button>}
            <button type="button" className="btn-quick-clear" onClick={() => setVal(col.index, original[col.index] ?? "")}>Clear</button>
          </span>
        );
        const title = <>{col.label}{col.required && <span className="req"> *</span>}</>;
        return (
          <div key={col.index} className={"field" + (dirty ? " dirty" : "") + (err ? " invalid" : "")} role={isGroup ? "group" : undefined}>
            {isGroup ? (
              <div className="legend-row"><span className="legend-text">{title}</span>{actions}</div>
            ) : (
              <div className="label-row"><label className="f" htmlFor={`f_${col.index}`}>{title}</label>{actions}</div>
            )}
            {renderControl(col)}
            {err && <div className="field-err">{err}</div>}
          </div>
        );
      })}
      <div className="btns">
        <button type="submit" className="btn-primary" disabled={busy}>{submitLabel}</button>
        {record && !isDraft && <button type="button" className="btn-outline" disabled={busy} onClick={() => onCopy(values)}>Tạo bản sao</button>}
        {record && !confirmDelete && <button type="button" className="btn-outline-danger" disabled={busy} onClick={() => setConfirmDelete(true)}>Xóa</button>}
        {record && confirmDelete && (
          <>
            <button type="button" className="btn-danger" onClick={() => { setConfirmDelete(false); onDelete(record); }}>Xác nhận xóa?</button>
            <button type="button" onClick={() => setConfirmDelete(false)}>Hủy</button>
          </>
        )}
      </div>
      {record && (
        <div className="form-footer-clear">
          <button type="button" className="link-clear" onClick={onNew}>Bỏ chọn / nhập bản ghi mới</button>
        </div>
      )}
    </form>
  );
}

/* ============================================================================
 * 6. OverviewMap - bản đồ tổng quan (Leaflet, tải động từ CDN, có SRI)
 * ========================================================================== */
let leafletPromise = null;

function loadLeaflet() {
  if (typeof window === "undefined") return Promise.reject(new Error("Không có window."));
  if (window.L) return Promise.resolve(window.L);
  if (leafletPromise) return leafletPromise;
  leafletPromise = new Promise((resolve, reject) => {
    if (!document.querySelector(`link[href="${LEAFLET_CSS}"]`)) {
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = LEAFLET_CSS;
      link.integrity = LEAFLET_CSS_SRI;
      link.crossOrigin = "";
      document.head.appendChild(link);
    }
    const script = document.createElement("script");
    script.src = LEAFLET_JS;
    script.integrity = LEAFLET_JS_SRI;
    script.crossOrigin = "";
    script.async = true;
    script.onload = () => (window.L ? resolve(window.L) : reject(new Error("Leaflet không khởi tạo được.")));
    script.onerror = () => { leafletPromise = null; reject(new Error("Không tải được Leaflet từ unpkg.com.")); };
    document.head.appendChild(script);
  });
  return leafletPromise;
}

const MARKER_STYLE = { radius: 7, color: "#fff", weight: 2, fillColor: "#04aa6d", fillOpacity: 0.95 };
const MARKER_SELECTED = { radius: 11, color: "#fff", weight: 3, fillColor: "#dc2626", fillOpacity: 1 };

function OverviewMap({ columns, allRecords, filteredRecords, selectedId, onPick }) {
  const locCols = useMemo(() => columns.slice(1).filter((c) => c.type === "location"), [columns]);
  const [scope, setScope] = useState("filtered");
  const [labels, setLabels] = useState(false);
  const [ready, setReady] = useState(false);
  const [loadErr, setLoadErr] = useState("");
  const containerRef = useRef(null);
  const mapRef = useRef(null);
  const layerRef = useRef(null);
  const markersRef = useRef({});
  const fitKeyRef = useRef("");
  const openKeyRef = useRef(null); // Marker đang mở popup (để mở lại sau khi dựng lại marker)
  const rebuildingRef = useRef(false);
  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;

  const source = scope === "all" ? allRecords : filteredRecords;

  const points = useMemo(() => {
    const out = [];
    source.forEach((r) =>
      locCols.forEach((c) => {
        const p = parseLocation(r.cells[c.index]);
        if (p) out.push({ key: `${r.id}::${c.index}`, id: r.id, colLabel: c.label, label: r.cells[1] || r.id, ...p });
      })
    );
    return out;
  }, [source, locCols]);

  useEffect(() => {
    let alive = true;
    loadLeaflet().then(() => alive && setReady(true)).catch((e) => alive && setLoadErr(e.message));
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (!ready || !containerRef.current || mapRef.current) return;
    const L = window.L;
    // Trên điện thoại: tắt kéo 1 ngón để không chặn cuộn trang (dùng 2 ngón để di chuyển/zoom)
    const map = L.map(containerRef.current, { dragging: !L.Browser.mobile }).setView(DEFAULT_CENTER, 11);
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "© OpenStreetMap" }).addTo(map);
    mapRef.current = map;
    layerRef.current = L.layerGroup().addTo(map);

    const timer = setTimeout(() => {
      if (mapRef.current) mapRef.current.invalidateSize();
    }, 100);

    return () => {
      clearTimeout(timer);
      map.remove();
      mapRef.current = null;
      layerRef.current = null;
      markersRef.current = {};
      fitKeyRef.current = "";
      openKeyRef.current = null;
    };
  }, [ready]);

  const fitAll = () => {
    const L = window.L;
    if (!L || !mapRef.current || points.length === 0) return;
    mapRef.current.fitBounds(L.latLngBounds(points.map((p) => [p.lat, p.lng])), { padding: [30, 30], maxZoom: 16 });
  };

  const buildPopup = (p) => {
    const box = document.createElement("div");
    box.className = "osm-popup";
    const title = document.createElement("div");
    title.className = "osm-popup-title";
    title.textContent = p.label;
    const sub = document.createElement("div");
    sub.className = "osm-popup-sub";
    sub.textContent = `${p.colLabel}: ${formatLatLng(p)}`;
    const links = document.createElement("div");
    links.className = "osm-popup-links";
    [["Apple Maps", appleMapsUrl(p, p.label)], ["Google Maps", googleMapsUrl(p)]].forEach(([text, href]) => {
      const a = document.createElement("a");
      a.href = href; a.target = "_blank"; a.rel = "noopener noreferrer"; a.textContent = text;
      links.appendChild(a);
    });
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "osm-popup-pick-btn";
    btn.textContent = "Chọn dòng lên form";
    btn.addEventListener("click", () => onPickRef.current(p.id));
    box.append(title, sub, links, btn);
    return box;
  };

  useEffect(() => {
    if (!ready || !mapRef.current || !layerRef.current) return;
    const L = window.L;
    const keepOpen = openKeyRef.current; // Ghi nhớ popup đang mở trước khi xóa marker cũ
    rebuildingRef.current = true;
    layerRef.current.clearLayers();
    markersRef.current = {};
    points.forEach((p) => {
      const m = L.circleMarker([p.lat, p.lng], MARKER_STYLE)
        .bindTooltip(p.label, { permanent: labels, direction: "top", offset: [0, -8], className: "osm-pin-label" })
        .bindPopup(buildPopup(p));
      m.on("popupopen", () => { openKeyRef.current = p.key; });
      m.on("popupclose", () => { if (!rebuildingRef.current && openKeyRef.current === p.key) openKeyRef.current = null; });
      m.addTo(layerRef.current);
      markersRef.current[p.key] = m;
    });
    rebuildingRef.current = false;
    const fitKey = points.map((p) => p.key).join("|");
    if (fitKey !== fitKeyRef.current) { fitKeyRef.current = fitKey; fitAll(); }
    if (keepOpen && markersRef.current[keepOpen]) markersRef.current[keepOpen].openPopup();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, points, labels]);

  useEffect(() => {
    if (!ready) return;
    points.forEach((p) => {
      const m = markersRef.current[p.key];
      if (!m) return;
      const sel = p.id === selectedId;
      m.setStyle(sel ? MARKER_SELECTED : MARKER_STYLE);
      m.setRadius(sel ? MARKER_SELECTED.radius : MARKER_STYLE.radius);
      m.getTooltip()?.getElement()?.classList.toggle("selected", sel);
      if (sel) m.bringToFront();
    });
  }, [ready, points, labels, selectedId]);

  useEffect(() => {
    if (!ready || !mapRef.current || !selectedId) return;
    const key = Object.keys(markersRef.current).find((k) => k.startsWith(`${selectedId}::`));
    const m = key && markersRef.current[key];
    if (m) { mapRef.current.panTo(m.getLatLng()); m.openPopup(); }
  }, [ready, selectedId]);

  return (
    <div>
      <div className="toolbar">
        <h2>Bản đồ tổng quan</h2>
        <div className="map-toolbar-actions">
          <select className="map-scope-select" value={scope} onChange={(e) => setScope(e.target.value)}>
            <option value="filtered">Theo kết quả lọc</option>
            <option value="all">Tất cả dữ liệu</option>
          </select>
          <label className="show-all-records"><input type="checkbox" checked={labels} onChange={(e) => setLabels(e.target.checked)} /> Hiện nhãn</label>
          <button type="button" onClick={fitAll} disabled={points.length === 0}>Căn toàn bộ điểm</button>
          <span className="count">{points.length} điểm</span>
        </div>
      </div>
      <div className="count map-hint">Dùng 2 ngón tay để di chuyển và phóng to bản đồ.</div>
      {loadErr ? (
        <div className="msg error">{loadErr}</div>
      ) : (
        <div className="osm-map-wrapper">
          <div ref={containerRef} className="osm-map-canvas" />
          {points.length === 0 && <div className="osm-empty-overlay">Chưa có điểm tọa độ hợp lệ để hiển thị.</div>}
        </div>
      )}
    </div>
  );
}

/* ============================================================================
 * 7. ErrorList - hàng đợi bản ghi lưu thất bại (lưu trong localStorage)
 * ========================================================================== */
const ACTION_LABEL = { create: "Thêm mới", update: "Cập nhật", delete: "Xóa" };

function ErrorList({ errors, onToForm, onRetry, onRetryAll, onClearAll, retrying }) {
  return (
    <div className="box errbox">
      <div className="toolbar">
        <strong>⚠ {errors.length} bản ghi chưa lưu được</strong>
        <div className="btns">
          <button type="button" className="btn-primary" disabled={retrying} onClick={onRetryAll}>Thử lại tất cả</button>
          <button type="button" className="btn-danger" disabled={retrying} onClick={onClearAll}>Xóa tất cả</button>
        </div>
      </div>
      <ul>
        {errors.map((e) => (
          <li key={e.id}>
            <span>
              <strong>[{ACTION_LABEL[e.action] || e.action}] {e.cells?.[1] || e.id}</strong>
              <br />
              <span style={{ fontSize: 12.5 }}>{e.message}</span>
            </span>
            <span className="btns">
              <button type="button" onClick={() => onToForm(e)}>Đưa lên form</button>
              <button type="button" className="btn-primary" disabled={retrying} onClick={() => onRetry(e)}>Thử lại</button>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/* ============================================================================
 * 8. APP CHÍNH
 * ========================================================================== */
const LOGIN_STYLES = {
  shell: { position: "relative", display: "flex", alignItems: "center", justifyContent: "center", padding: 16, background: "#f1f5f9" },
  card: { width: "100%", maxWidth: 380, background: "#fff", border: "1px solid #e2e8f0", borderRadius: 14, padding: 24, boxShadow: "0 8px 20px rgba(15, 23, 42, 0.06)" },
  title: { margin: "0 0 4px", fontSize: 20, fontWeight: 700, color: "#0f172a", textAlign: "center" },
  sub: { margin: "0 0 18px", fontSize: 13, color: "#64748b", textAlign: "center" },
  errBox: { padding: "8px 12px", marginBottom: 14, borderRadius: 8, background: "#fef2f2", border: "1px solid #fecaca", color: "#991b1b", fontSize: 13.5 },
  submitBtn: { width: "100%", height: 42, border: "none", borderRadius: 8, background: "#04aa6d", color: "#fff", fontSize: 15, fontWeight: 600, cursor: "pointer" },
};

function EyeIcon({ off }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z" />
      <circle cx="12" cy="12" r="3" />
      {off && <line x1="3" y1="3" x2="21" y2="21" />}
    </svg>
  );
}

function LoginScreen({ onLoggedIn, notice }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPwd, setShowPwd] = useState(false);
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [errorKey, setErrorKey] = useState(0);

  useEffect(() => {
    const saved = lsGet(LS_REMEMBER, null);
    if (saved?.username) { setUsername(saved.username); setRemember(true); }
  }, []);

  const fail = (text) => { setError(text); setErrorKey((k) => k + 1); };

  const submit = async (e) => {
    e.preventDefault();
    if (!username.trim() || !password.trim()) { fail("Vui lòng nhập tên đăng nhập và mật khẩu."); return; }
    setBusy(true);
    setError("");
    try {
      onLoggedIn(await apiLogin(username.trim(), password), remember);
    } catch (err) {
      fail(err.message);
    } finally {
      setBusy(false);
    }
  };

  const shownError = error || notice;

  return (
    <div className="auth-shell" style={LOGIN_STYLES.shell}>
      <form className="auth-card" style={LOGIN_STYLES.card} onSubmit={submit} noValidate>
        <h1 style={LOGIN_STYLES.title}>Đăng nhập</h1>
        <p style={LOGIN_STYLES.sub}>Quản lý dữ liệu Google Sheets</p>
        {shownError && (
          <div key={errorKey} className="auth-login-error" style={LOGIN_STYLES.errBox} role="alert">{shownError}</div>
        )}
        <div className="auth-field">
          <input id="lg_user" type="text" placeholder=" " value={username} autoComplete="username" onChange={(e) => setUsername(e.target.value)} />
          <label className="auth-floating-label" htmlFor="lg_user">Tên đăng nhập</label>
        </div>
        <div className="auth-field auth-password-field">
          <input id="lg_pass" type={showPwd ? "text" : "password"} placeholder=" " value={password} autoComplete="current-password" onChange={(e) => setPassword(e.target.value)} />
          <label className="auth-floating-label" htmlFor="lg_pass">Mật khẩu</label>
          <button
            type="button"
            className="auth-eye-btn"
            onClick={() => setShowPwd((v) => !v)}
            aria-label={showPwd ? "Ẩn mật khẩu" : "Hiện mật khẩu"}
            aria-pressed={showPwd}
            title={showPwd ? "Ẩn mật khẩu" : "Hiện mật khẩu"}
          >
            <EyeIcon off={showPwd} />
          </button>
        </div>
        <label className="show-all-records auth-remember">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} /> Ghi nhớ đăng nhập
        </label>
        <button type="submit" className="auth-submit" style={LOGIN_STYLES.submitBtn} disabled={busy}>
          {busy ? "Đang đăng nhập..." : "Đăng nhập"}
        </button>
      </form>
    </div>
  );
}

export default function App() {
  const [booting, setBooting] = useState(true);
  const [auth, setAuth] = useState(null);
  const [loginNotice, setLoginNotice] = useState("");
  const [meta, setMeta] = useState({ header: [], inputType: [] });
  const [records, setRecords] = useState([]);
  const [errors, setErrors] = useState([]);
  const [syncing, setSyncing] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState({});
  const [showAll, setShowAll] = useState(false);
  const [selectedId, setSelectedId] = useState(null);
  const [retrying, setRetrying] = useState(false);
  const [msg, setMsg] = useState(null);
  const [formNonce, setFormNonce] = useState(0); // Đổi giá trị này để reset hoàn toàn form (sau khi thêm mới)

  const msgTimer = useRef(null);
  const scrollTimer = useRef(null);
  const resyncTimer = useRef(null);
  const formBoxRef = useRef(null);

  const recordsRef = useRef([]);
  const errorsRef = useRef([]);
  const serverSigRef = useRef(null);
  const metaSigRef = useRef("");
  const fetchingRef = useRef(false);
  const lastSyncRef = useRef(0);
  const deletingRef = useRef(new Set());
  const loadDataRef = useRef(null);
  // Đếm thao tác ghi: inflight = số đang chạy, version = tăng mỗi lần bắt đầu/kết thúc
  const mutRef = useRef({ inflight: 0, version: 0 });

  recordsRef.current = records;
  errorsRef.current = errors;

  const columns = useMemo(() => buildColumns(meta.header, meta.inputType), [meta]);
  const filtered = useMemo(() => filterRecords(records, columns, search, filters), [records, columns, search, filters]);
  const selectedRecord = useMemo(() => records.find((r) => r.id === selectedId) || null, [records, selectedId]);
  const hasLocation = columns.some((c, i) => i > 0 && c.type === "location");

  useEffect(() => () => {
    clearTimeout(msgTimer.current);
    clearTimeout(scrollTimer.current);
    clearTimeout(resyncTimer.current);
  }, []);

  const notify = useCallback((type, text) => {
    setMsg({ type, text });
    clearTimeout(msgTimer.current);
    if (type === "success") msgTimer.current = setTimeout(() => setMsg(null), 4000);
  }, []);

  const beginMutation = () => { mutRef.current.inflight += 1; mutRef.current.version += 1; };
  const endMutation = () => { mutRef.current.inflight = Math.max(0, mutRef.current.inflight - 1); mutRef.current.version += 1; };

  /** Chọn dòng; đồng thời bỏ các bản nháp (bản sao chưa lưu) không còn được chọn */
  const changeSelection = (id) => {
    setRecords((rs) => (rs.some((r) => r.status === "draft" && r.id !== id) ? rs.filter((r) => !(r.status === "draft" && r.id !== id)) : rs));
    setSelectedId(id);
  };

  useEffect(() => {
    const checkValid = (a) => a?.token && (!a.expiresAt || Date.parse(a.expiresAt) > Date.now());
    const localAuth = lsGet(LS_AUTH, null, "local");
    const sessionAuth = lsGet(LS_AUTH, null, "session");
    const saved = checkValid(localAuth) ? localAuth : checkValid(sessionAuth) ? sessionAuth : null;
    const errs = lsGet(LS_ERRORS, []);

    if (saved) {
      setAuth(saved);
      const cache = lsGet(LS_DATA, null);
      if (cache && Array.isArray(cache.header) && Array.isArray(cache.rows) && cache.header.length > 0) {
        const cols = buildColumns(cache.header, cache.inputType || []);
        const merged = applyErrors(rowsToRecords(cache.rows, cols), errs, cols);
        metaSigRef.current = JSON.stringify([cache.header, cache.inputType || []]);
        serverSigRef.current = cache.sig || null;
        setMeta({ header: cache.header, inputType: cache.inputType || [] });
        setRecords(merged.records);
        setErrors(merged.errors);
        setBooting(false);
        return;
      }
    } else {
      lsSet(LS_AUTH, null, "local");
      lsSet(LS_AUTH, null, "session");
      lsSet(LS_DATA, null);
    }
    setErrors(errs);
    setBooting(false);
  }, []);

  useEffect(() => { if (!booting) lsSet(LS_ERRORS, errors); }, [errors, booting]);

  // Ghi cache (debounce 400ms). Nếu còn dòng chưa lưu xong -> sig = null để lần mở sau buộc đối chiếu lại với server
  useEffect(() => {
    if (booting || !auth || meta.header.length === 0) return;
    const t = setTimeout(() => {
      const dirty = records.some((r) => !isTempId(r.id) && r.status !== "ok") || deletingRef.current.size > 0;
      lsSet(LS_DATA, {
        header: meta.header,
        inputType: meta.inputType,
        rows: records.filter((r) => !isTempId(r.id)).map((r) => r.cells),
        sig: dirty ? null : serverSigRef.current,
        savedAt: Date.now(),
      });
    }, 400);
    return () => clearTimeout(t);
  }, [records, meta, auth, booting]);

  const logout = useCallback((message = "") => {
    if (auth) apiLogout(auth);
    lsSet(LS_AUTH, null, "local");
    lsSet(LS_AUTH, null, "session");
    lsSet(LS_DATA, null);
    serverSigRef.current = null;
    metaSigRef.current = "";
    setAuth(null);
    setRecords([]);
    setMeta({ header: [], inputType: [] });
    setSelectedId(null);
    setLoginNotice(message);
  }, [auth]);

  const handleLoggedIn = (a, remember) => {
    // Đổi người dùng trên cùng trình duyệt -> xóa hàng đợi lỗi của người trước
    const who = String(a.username || "").toLowerCase();
    const last = lsGet(LS_LAST_USER, null);
    if (last && last !== who) {
      lsSet(LS_ERRORS, null);
      errorsRef.current = [];
      setErrors([]);
    }
    lsSet(LS_LAST_USER, who);

    lsSet(LS_AUTH, null, "local");
    lsSet(LS_AUTH, null, "session");
    lsSet(LS_AUTH, a, remember ? "local" : "session");
    lsSet(LS_REMEMBER, remember ? { username: a.username } : null);
    setLoginNotice("");
    setAuth(a);
  };

  /** Hẹn đồng bộ lại sau một khoảng ngắn (khi đang có thao tác ghi dở) */
  const scheduleResync = useCallback((manual) => {
    clearTimeout(resyncTimer.current);
    resyncTimer.current = setTimeout(() => loadDataRef.current?.(manual), RESYNC_DELAY_MS);
  }, []);

  const loadData = useCallback(async (manual = false) => {
    if (!auth || fetchingRef.current) return;
    // Đang có thao tác ghi -> đợi xong mới đồng bộ, tránh dữ liệu cũ đè lên dữ liệu vừa lưu
    if (mutRef.current.inflight > 0) { scheduleResync(manual); return; }
    fetchingRef.current = true;
    setSyncing(true);
    if (manual) setLoadError("");
    try {
      const startVersion = mutRef.current.version;
      const res = await apiGetData(auth);

      // Trong lúc chờ phản hồi có thao tác ghi bắt đầu/kết thúc -> kết quả này đã cũ, bỏ và tải lại
      if (mutRef.current.inflight > 0 || mutRef.current.version !== startVersion) {
        scheduleResync(manual);
        return;
      }

      const header = res.header || [];
      const inputType = res.inputType || [];
      const cols = buildColumns(header, inputType);
      const server = rowsToRecords(res.data, cols);
      const sig = snapshotSig(header, inputType, server);
      lastSyncRef.current = Date.now();
      setLoadError("");
      if (sig === serverSigRef.current) {
        if (manual) notify("success", "Dữ liệu đã là mới nhất.");
        return;
      }
      serverSigRef.current = sig;
      const merged = applyErrors(server, errorsRef.current, cols);
      let next = merged.records.filter((r) => !deletingRef.current.has(r.id));
      const pending = recordsRef.current.filter((r) => r.status === "pending");
      if (pending.length) {
        const pm = new Map(pending.map((r) => [r.id, r]));
        next = next.map((r) => pm.get(r.id) || r);
      }
      recordsRef.current
        .filter((r) => isTempId(r.id))
        .forEach((draft) => { if (!next.some((r) => r.id === draft.id)) next.push(draft); });
      const metaSig = JSON.stringify([header, inputType]);
      if (metaSig !== metaSigRef.current) { metaSigRef.current = metaSig; setMeta({ header, inputType }); }
      setRecords(next);
      if (merged.errors.length !== errorsRef.current.length) setErrors(merged.errors);
      if (manual) notify("success", "Đã cập nhật dữ liệu mới nhất.");
    } catch (err) {
      if (isAuthError(err)) logout(err.message);
      else if (manual || recordsRef.current.length === 0) setLoadError(err.message);
    } finally {
      fetchingRef.current = false;
      setSyncing(false);
    }
  }, [auth, logout, notify, scheduleResync]);

  loadDataRef.current = loadData;

  useEffect(() => { if (auth) loadDataRef.current(false); }, [auth]);

  useEffect(() => {
    if (!auth) return;
    const onVisible = () => {
      if (document.visibilityState === "visible" && Date.now() - lastSyncRef.current > BACKGROUND_SYNC_MS) loadDataRef.current(false);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [auth]);

  const patchRecord = (id, patch) => setRecords((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  const addError = (entry) => setErrors((es) => [...es.filter((e) => e.id !== entry.id), entry]);
  const removeError = (id) => setErrors((es) => es.filter((e) => e.id !== id));

  const handleFail = (err, entry) => {
    if (isAuthError(err)) { logout(err.message); return; }
    addError({ ...entry, message: err.message, time: Date.now() });
    notify("error", `Chưa lưu được: ${err.message}`);
  };

  const sendCreate = async (tempId, cells) => {
    beginMutation();
    patchRecord(tempId, { status: "pending" });
    try {
      const res = await apiMutate(auth, "create", tempId, cellsToData(columns, cells));
      const realId = String(res.id || tempId);
      setRecords((rs) => {
        if (realId !== tempId && rs.some((r) => r.id === realId)) return rs.filter((r) => r.id !== tempId);
        return rs.map((r) => (r.id === tempId ? { ...r, id: realId, cells: [realId, ...r.cells.slice(1)], status: "ok" } : r));
      });
      setSelectedId((s) => (s === tempId ? realId : s));
      removeError(tempId);
      notify("success", "Đã thêm bản ghi.");
    } catch (err) {
      patchRecord(tempId, { status: "error" });
      handleFail(err, { id: tempId, action: "create", cells });
    } finally {
      endMutation();
    }
  };

  const sendUpdate = async (id, cells) => {
    beginMutation();
    patchRecord(id, { cells, status: "pending" });
    try {
      await apiMutate(auth, "update", id, cellsToData(columns, cells));
      patchRecord(id, { status: "ok" });
      removeError(id);
      notify("success", "Đã cập nhật.");
    } catch (err) {
      patchRecord(id, { status: "error" });
      handleFail(err, { id, action: "update", cells });
    } finally {
      endMutation();
    }
  };

  const sendDelete = async (id, cells, isRetry = false) => {
    beginMutation();
    const index = Math.max(0, recordsRef.current.findIndex((r) => r.id === id));
    deletingRef.current.add(id);
    if (isRetry) patchRecord(id, { status: "pending" });
    else setRecords((rs) => rs.filter((r) => r.id !== id));
    setSelectedId((s) => (s === id ? null : s));
    try {
      await apiMutate(auth, "delete", id, {});
      if (isRetry) setRecords((rs) => rs.filter((r) => r.id !== id));
      removeError(id);
      notify("success", "Đã xóa bản ghi.");
    } catch (err) {
      setRecords((rs) => {
        if (rs.some((r) => r.id === id)) return rs.map((r) => (r.id === id ? { ...r, status: "error" } : r));
        const next = rs.slice();
        next.splice(Math.min(index, next.length), 0, { id, cells, status: "error" });
        return next;
      });
      handleFail(err, { id, action: "delete", cells });
    } finally {
      deletingRef.current.delete(id);
      endMutation();
    }
  };

  const handleSave = (cells, existing) => {
    if (!existing) {
      const tempId = makeTempId();
      const tempCells = [tempId, ...cells.slice(1)];
      setRecords((rs) => [...rs, { id: tempId, cells: tempCells, status: "pending" }]);
      setSelectedId(null);
      setFormNonce((n) => n + 1); // Xóa trắng form -> không thể bấm "Thêm mới" lần nữa với cùng dữ liệu
      sendCreate(tempId, tempCells);
    } else if (isTempId(existing.id)) {
      const tempCells = [existing.id, ...cells.slice(1)];
      patchRecord(existing.id, { cells: tempCells });
      sendCreate(existing.id, tempCells);
    } else {
      sendUpdate(existing.id, [existing.id, ...cells.slice(1)]);
    }
  };

  const handleCopy = (cells) => {
    const tempId = makeTempId();
    const tempCells = [tempId, ...cells.slice(1)];
    // Mỗi lúc chỉ giữ 1 bản nháp
    setRecords((rs) => [...rs.filter((r) => r.status !== "draft"), { id: tempId, cells: tempCells, status: "draft" }]);
    setSelectedId(tempId);
    requestAnimationFrame(() => {
      formBoxRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      if (!isTouch()) {
        const firstInput = formBoxRef.current?.querySelector("input:not([type='checkbox']):not([type='radio']), select, textarea");
        firstInput?.focus?.({ preventScroll: true });
      }
    });
    notify("success", "Đã sao chép dữ liệu. Chỉnh sửa rồi bấm Lưu bản sao.");
  };

  const handleDelete = (rec) => {
    if (isTempId(rec.id)) {
      setRecords((rs) => rs.filter((r) => r.id !== rec.id));
      removeError(rec.id);
      setSelectedId(null);
      return;
    }
    sendDelete(rec.id, rec.cells);
  };

  const retryOne = async (e) => {
    if (e.action === "create") await sendCreate(e.id, e.cells);
    else if (e.action === "update") await sendUpdate(e.id, e.cells);
    else await sendDelete(e.id, e.cells, true);
  };

  const retryAll = async () => {
    setRetrying(true);
    for (const e of [...errorsRef.current]) await retryOne(e);
    setRetrying(false);
  };

  const clearAllErrors = () => {
    if (typeof window !== "undefined" && !window.confirm("Xóa tất cả bản ghi lỗi? Dữ liệu chưa lưu sẽ mất.")) return;
    const dropIds = new Set(errorsRef.current.filter((e) => e.action === "create").map((e) => e.id));
    setRecords((rs) => rs.filter((r) => !dropIds.has(r.id)).map((r) => (r.status === "error" ? { ...r, status: "ok" } : r)));
    setErrors([]);
    errorsRef.current = [];
    setSelectedId(null);
    serverSigRef.current = null;
    loadData(true);
  };

  /** Chọn dòng, cuộn mượt tới form; chỉ focus ô nhập đầu tiên trên máy không cảm ứng (tránh bật bàn phím) */
  const pickAndScroll = (id) => {
    changeSelection(id);
    clearTimeout(scrollTimer.current);
    requestAnimationFrame(() => {
      scrollTimer.current = setTimeout(() => {
        const box = formBoxRef.current;
        if (!box) return;
        box.scrollIntoView({ behavior: "smooth", block: "start" });
        if (isTouch()) return;
        const firstInput = box.querySelector("input:not([type='checkbox']):not([type='radio']), select, textarea");
        if (firstInput && typeof firstInput.focus === "function") {
          try { firstInput.focus({ preventScroll: true }); } catch { /* bỏ qua nếu trình duyệt chặn */ }
        }
      }, 60);
    });
  };

  if (booting) return <style>{CSS}</style>;
  if (!auth) {
    return (
      <>
        <style>{CSS}</style>
        <LoginScreen onLoggedIn={handleLoggedIn} notice={loginNotice} />
      </>
    );
  }

  const noData = records.length === 0 && meta.header.length === 0;

  return (
    <>
      <style>{CSS}</style>
      <div className="app">
        <div className="box top">
          <span className="count">{syncing && !noData ? "Đang đồng bộ ngầm..." : ""}</span>
          <span className="user"> {auth.fullName || auth.username}</span>
          <div className="btns">
            <button type="button" onClick={() => loadData(true)} disabled={syncing}>{syncing ? "Đang tải..." : "Làm mới"}</button>
            <button type="button" onClick={() => logout()}>Đăng xuất</button>
          </div>
        </div>

        <div className="box">
          <DataTable
            columns={columns}
            records={filtered}
            search={search}
            onSearch={setSearch}
            filters={filters}
            onFilters={setFilters}
            showAll={showAll}
            onShowAll={setShowAll}
            selectedId={selectedId}
            onSelect={(id) => (isPhone() ? pickAndScroll(id) : changeSelection(id))}
            loading={syncing && noData}
          />
        </div>

        {msg && (
          <div className={"msg toast " + msg.type} role="status">
            <span>{msg.text}</span>
            <button type="button" className="msg-close" onClick={() => setMsg(null)} aria-label="Đóng">×</button>
          </div>
        )}

        {loadError && (
          <div className="msg error" style={{ marginTop: 14 }}>
            <span>{loadError}</span>
            <button type="button" onClick={() => loadData(true)} disabled={syncing}>Thử lại</button>
          </div>
        )}

        {errors.length > 0 && (
          <ErrorList errors={errors} retrying={retrying} onToForm={(e) => pickAndScroll(e.id)} onRetry={retryOne} onRetryAll={retryAll} onClearAll={clearAllErrors} />
        )}

        <div className="box form-box" ref={formBoxRef}>
          {columns.length > 1 ? (
            <RecordForm key={formNonce} columns={columns} record={selectedRecord} onSave={handleSave} onDelete={handleDelete} onNew={() => changeSelection(null)} onCopy={handleCopy} />
          ) : (
            <p className="count">{syncing ? "Đang tải cấu trúc bảng..." : "Chưa có cấu trúc cột."}</p>
          )}
        </div>

        {hasLocation && (
          <div className="box">
            <OverviewMap columns={columns} allRecords={records} filteredRecords={filtered} selectedId={selectedId} onPick={pickAndScroll} />
          </div>
        )}
      </div>
    </>
  );
}

const CSS = `
*,*::before,*::after{box-sizing:border-box}
body{margin:0;background:#f8fafc;color:#1f2937;font-family:-apple-system,BlinkMacSystemFont,Roboto,Arial,sans-serif}
.app{max-width:1100px;margin:0 auto;padding:12px}
.box{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:14px;margin-top:14px;box-shadow:0 1px 3px rgba(0,0,0,.04)}
.form-box{scroll-margin-top:16px}
.top,.toolbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.toolbar{justify-content:space-between;margin-bottom:10px}
.search-bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;flex:1 1 320px}
.search-bar input{flex:1 1 200px;max-width:340px;margin-bottom:0!important}
.show-all-records{display:inline-flex;align-items:center;gap:6px;white-space:nowrap;font-size:13px;color:#374151}
.show-all-records input{width:16px;height:16px;flex:0 0 auto;max-width:none;margin:0;accent-color:#04aa6d}
.btn-filter-toggle{display:inline-flex;align-items:center;gap:6px}
.btn-filter-toggle.active{background:#ecfdf5;border-color:#04aa6d;color:#065f46}
.filter-badge{display:inline-flex;align-items:center;justify-content:center;min-width:20px;height:20px;padding:0 6px;border-radius:999px;background:#04aa6d;color:#fff;font-size:12px;font-weight:700}
.btn-ghost{background:transparent;border-color:transparent;color:#6b7280}
.btn-ghost:hover:not(:disabled){background:#f1f5f9;color:#111827}
.col-filter-panel{background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:12px;margin-bottom:12px}
.col-filter-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:10px}
.col-filter-item label{display:block;font-size:12.5px;font-weight:600;color:#374151;margin-bottom:4px}
.col-filter-item select{height:36px;font-size:14px;padding:6px 32px 6px 10px;margin-bottom:0!important}
.count{font-size:13px;color:#6b7280}
.wrap{overflow-x:auto;transition:opacity .2s}
.wrap.busy{opacity:.45;pointer-events:none}
table{border-collapse:collapse;width:100%}
th,td{border:1px solid #e5e7eb;padding:8px 10px;font-size:14px;text-align:left;vertical-align:top}
th{background:#04aa6d;color:#fff;white-space:nowrap}
tbody tr{cursor:pointer}
tbody tr:nth-child(even){background:#f9fafb}
tbody tr:hover{background:#ecfdf5}
tbody tr:focus-visible{outline:2px solid #04aa6d;outline-offset:-2px}
tr.selected{background:#d1fae5!important;font-weight:500}
tr.err{color:#dc2626;background:#fef2f2!important}
.cell{width:100%;height:55px;overflow-x:hidden;overflow-y:auto;word-break:break-word;overflow-wrap:anywhere}
.pager{display:flex;gap:6px;justify-content:center;align-items:center;flex-wrap:wrap;margin-top:10px}
.form-header-id{display:flex;justify-content:flex-start;font-size:13px;color:#6b7280;margin-bottom:8px}
.form-footer-clear{display:flex;justify-content:flex-end;margin-top:4px}
.link-clear{min-height:auto;padding:2px 4px;border:0;background:transparent;color:#6b7280;font-size:13px;font-weight:500}
.link-clear:hover:not(:disabled){background:transparent;color:#dc2626;text-decoration:underline}
label.f{display:block;font-weight:600;font-size:14px;margin-bottom:5px}
.req{color:#dc2626}
.field{margin-bottom:12px;border-left:3px solid transparent;padding-left:8px}
.label-row,.legend-row{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;width:100%;min-height:22px;margin-bottom:5px}
.label-row label.f,.legend-row{margin-bottom:0}
.field-quick-actions{flex:0 0 auto;display:inline-flex;align-items:center;gap:4px}
.btn-quick-save,.btn-quick-clear{flex:0 0 auto;min-height:22px;height:22px;line-height:1;padding:0 7px;border-radius:6px;font-size:12px;font-weight:600;white-space:nowrap}
.btn-quick-save{border:1px solid #04aa6d;background:#04aa6d;color:#fff;box-shadow:0 1px 2px rgba(4,170,109,.22)}
.btn-quick-clear{border:1px solid #fca5a5;background:#fff;color:#dc2626}
.btn-quick-save:hover:not(:disabled){background:#038d5a;border-color:#038d5a}
.btn-quick-clear:hover:not(:disabled){background:#fef2f2;border-color:#f87171}
input,select,textarea{font:inherit;font-size:16px;color:#111827;background:#fff;border:1px solid #cbd5e1;border-radius:8px;max-width:100%}
input[type="text"],input[type="date"],input[type="number"],input[type="tel"],input[type="email"],input[type="url"],input[type="time"],input[type="datetime-local"],select,textarea{width:100%;min-width:0;padding:8px 12px;display:block;margin-bottom:6px}
input[type="text"],input[type="date"],input[type="time"],input[type="datetime-local"],select{height:42px}
select{-webkit-appearance:none;appearance:none;padding-right:36px;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='%23475569' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='6 9 12 15 18 9'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 12px center;background-size:16px}
input:focus,select:focus,textarea:focus{outline:none;border-color:#04aa6d;box-shadow:0 0 0 3px rgba(4,170,109,.16)}
input[type="date"],input[type="time"],input[type="datetime-local"]{-webkit-appearance:none;appearance:none;display:block;width:100%;min-width:0;max-width:100%;height:42px;text-align:left}
input::-webkit-date-and-time-value{text-align:left;min-height:1.2em}
input::-webkit-datetime-edit{padding:0}
.loc-actions{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin-top:4px}
.field-hint{font-size:12px;color:#6b7280;margin:0 0 4px}
.btn-loc{min-height:36px;padding:6px 12px;font-size:13.5px;background:#eff6ff;border-color:#93c5fd;color:#1d4ed8}
.btn-loc:hover:not(:disabled){background:#dbeafe;border-color:#60a5fa}
.btn-loc-clear{min-height:36px;padding:6px 10px;font-size:13px;background:#fff;border-color:#fca5a5;color:#dc2626}
.btn-loc-clear:hover:not(:disabled){background:#fef2f2;border-color:#f87171}
.map-link{color:#0284c7;font-weight:600;text-decoration:underline;white-space:nowrap}
.map-link:hover{color:#0369a1}
.map-links-group{display:inline-flex;flex-wrap:wrap;align-items:center;gap:6px}
.chip{display:inline-flex;align-items:center;gap:6px;font-weight:400;font-size:14px;margin:0 8px 6px 0;padding:6px 12px;border:1px solid #d1d5db;border-radius:8px;cursor:pointer}
.chip input{width:16px;height:16px;margin:0;accent-color:#04aa6d}
button{font:inherit;font-size:14px;font-weight:600;min-height:40px;padding:8px 14px;border:1px solid #cbd5e1;border-radius:8px;background:#fff;color:#1f2937;cursor:pointer}
button:hover:not(:disabled){background:#f1f5f9;border-color:#94a3b8}
button:disabled{opacity:.5;cursor:not-allowed}
.btn-primary{background:#04aa6d;border-color:#04aa6d;color:#fff}
.btn-primary:hover:not(:disabled){background:#038d5a;border-color:#038d5a}
.btn-danger{background:#dc2626;border-color:#dc2626;color:#fff}
.btn-danger:hover:not(:disabled){background:#b91c1c;border-color:#b91c1c}
.btns{display:flex;flex-wrap:wrap;gap:6px}
.msg{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:0 0 12px;padding:8px 12px;border-radius:8px;border:1px solid;font-size:14px}
.msg.toast{position:fixed;left:12px;right:12px;bottom:calc(12px + env(safe-area-inset-bottom));z-index:1000;max-width:560px;margin:0 auto;box-shadow:0 6px 20px rgba(0,0,0,.18)}
.msg-close{min-height:24px;padding:0 6px;border:0;background:transparent;color:inherit;font-size:18px;line-height:1}
.msg-close:hover:not(:disabled){background:rgba(0,0,0,.06)}
.msg.success,.msg.info{color:#065f46;background:#ecfdf5;border-color:#a7f3d0}
.msg.error{color:#991b1b;background:#fef2f2;border-color:#fecaca}
.errbox{background:#fef2f2;border-color:#fecaca}
.errbox ul{margin:0;padding:0}
.errbox li{list-style:none;display:flex;gap:8px;justify-content:space-between;align-items:center;flex-wrap:wrap;padding:8px 10px;margin-top:6px;background:#fff;border:1px solid #fecaca;border-radius:8px;font-size:13.5px;color:#7f1d1d}
.errbox button{min-height:32px;padding:4px 10px;font-size:13px}
.map-toolbar-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.map-scope-select{width:auto!important;height:34px!important;font-size:13px!important;padding:4px 30px 4px 10px!important;margin-bottom:0!important}
.map-hint{display:none;margin-bottom:6px}
.osm-map-wrapper{position:relative;width:100%;height:380px;border-radius:10px;overflow:hidden;border:1px solid #cbd5e1;background:#f1f5f9}
.osm-map-canvas{width:100%;height:100%;z-index:1}
.osm-empty-overlay{position:absolute;inset:0;z-index:500;display:flex;align-items:center;justify-content:center;padding:16px;text-align:center;background:rgba(248,250,252,.82);color:#475569;font-size:14px;font-weight:500;pointer-events:none}
.osm-pin-label{background:rgba(255,255,255,.95);border:1px solid #04aa6d;border-radius:6px;color:#065f46;font-weight:600;font-size:12px;padding:2px 6px;box-shadow:0 1px 3px rgba(0,0,0,.14)}
.osm-popup{font-family:-apple-system,BlinkMacSystemFont,Roboto,Arial,sans-serif;line-height:1.4}
.osm-popup-title{font-weight:700;font-size:14px;color:#111827;margin-bottom:3px}
.osm-popup-sub{font-size:12px;color:#6b7280;margin-bottom:8px}
.osm-popup-links{display:flex;align-items:center;gap:6px;font-size:13px;font-weight:600;margin-bottom:8px}
.osm-popup-links a{color:#0284c7;text-decoration:underline}
.osm-popup-pick-btn{width:100%;min-height:30px;padding:4px 8px;font-size:12.5px;border-radius:6px;background:#ecfdf5;border:1px solid #04aa6d;color:#065f46}
.osm-popup-pick-btn:hover{background:#d1fae5}
h1,h2{margin:0}
h2{font-size:16px}
.top .user{font-size:14px;color:#374151}
tr.pending{opacity:.6}
.field-err{color:#dc2626;font-size:13px;margin-top:2px}
.field.invalid input,.field.invalid select,.field.invalid textarea{border-color:#dc2626}
.field.dirty{border-left-color:#f59e0b}
.legend-text{font-weight:600;font-size:14px}
.btn-outline{border-color:#93c5fd;color:#1d4ed8;background:#eff6ff}
.btn-outline:hover:not(:disabled){background:#dbeafe;border-color:#60a5fa}
.btn-outline-danger{border-color:#fca5a5;color:#dc2626}
.btn-outline-danger:hover:not(:disabled){background:#fef2f2;border-color:#f87171}
.osm-pin-label.selected,.leaflet-tooltip.osm-pin-label.selected{border-color:#dc2626;color:#991b1b;background:#fef2f2}
@media (max-width:600px){
  .app{padding:8px}
  .osm-map-wrapper{height:320px}
  .btns{display:grid;grid-template-columns:1fr 1fr}
  .btn-quick-save,.btn-quick-clear{min-height:32px;height:32px;padding:0 10px;font-size:13px}
  .cell{height:auto;max-height:66px;overscroll-behavior:contain}
  th,td{padding:6px 8px;font-size:13px}
  .col-filter-item select,.map-scope-select{font-size:16px!important}
  .map-hint{display:block}
}
@keyframes authgate-card-enter{from{opacity:0;transform:translateY(16px) scale(.985)}to{opacity:1;transform:translateY(0) scale(1)}}
@keyframes authgate-orb-float{0%,100%{transform:translate3d(0,0,0)}50%{transform:translate3d(10px,-12px,0)}}
@keyframes authgate-error-shake{25%{transform:translateX(-4px)}75%{transform:translateX(4px)}}
.auth-shell{min-height:100vh;min-height:100dvh;isolation:isolate;overflow:hidden;background:radial-gradient(circle at 20% 20%,#d1fae5 0,transparent 34%),radial-gradient(circle at 80% 75%,#dbeafe 0,transparent 36%),#f1f5f9!important}
.auth-shell::before{content:"";position:absolute;z-index:-1;width:280px;height:280px;top:8%;right:12%;border-radius:50%;background:rgba(4,170,109,.08);filter:blur(2px);animation:authgate-orb-float 7s ease-in-out infinite}
.auth-card{position:relative;z-index:0;animation:authgate-card-enter .45s cubic-bezier(.2,.75,.25,1) both;transition:transform .22s ease,box-shadow .22s ease}
.auth-card:hover{transform:translateY(-3px);box-shadow:0 18px 38px rgba(15,23,42,.12)!important}
.auth-field{position:relative;margin:18px 0 14px}
.auth-field input{width:100%;height:54px!important;margin:0!important;padding:18px 12px 6px!important;border:1px solid #cbd5e1!important;border-radius:9px;background:#fff;font:inherit;font-size:16px;transition:border-color .18s ease,box-shadow .18s ease}
.auth-field input:focus{outline:none;border-color:#04aa6d!important;box-shadow:0 0 0 3px rgba(4,170,109,.15)}
.auth-floating-label{position:absolute;top:50%;left:12px;transform:translateY(-50%);color:#64748b;font-size:14px;line-height:1;padding:0 4px;background:#fff;pointer-events:none;transition:top .16s ease,transform .16s ease,color .16s ease,font-size .16s ease}
.auth-field input:focus+.auth-floating-label,.auth-field input:not(:placeholder-shown)+.auth-floating-label{top:0;transform:translateY(-50%);color:#047857;font-size:11px;font-weight:600}
.auth-password-field input{padding-right:64px!important}
.auth-eye-btn{position:absolute;top:10px!important;right:6px;height:32px;width:34px;min-height:0;padding:0;border:0;border-radius:6px;background:transparent;color:#475569;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:background .16s ease,color .16s ease}
.auth-eye-btn:hover:not(:disabled){background:#f1f5f9;color:#047857}
.auth-eye-btn:focus-visible{outline:2px solid #04aa6d;outline-offset:1px}
.auth-remember{margin:0 0 16px;font-size:14px}
.auth-submit{transition:transform .16s ease,box-shadow .16s ease,background .16s ease!important}
.auth-submit:hover:not(:disabled){transform:translateY(-1px);box-shadow:0 6px 14px rgba(4,170,109,.22);background:#038d5a!important;border-color:#038d5a}
.auth-submit:active:not(:disabled){transform:translateY(0);box-shadow:none}
.auth-login-error{animation:authgate-error-shake .25s ease-in-out}
@media (prefers-reduced-motion:reduce){.auth-shell::before,.auth-card,.auth-field input,.auth-floating-label,.auth-eye-btn,.auth-submit,.auth-login-error{animation:none!important;transition:none!important}}
`;
