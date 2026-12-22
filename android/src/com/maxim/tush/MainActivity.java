package com.maxim.tush;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.pdf.PdfRenderer;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import android.provider.Settings;
import android.view.KeyEvent;
import android.view.View;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * «Тушь» — читалка манги: MangaDex, MangaLib, ReManga, Comick и
 * Madara-сайты онлайн, скачанные главы и импорт CBZ/ZIP/PDF офлайн.
 * Интерфейс в assets/www, локальные страницы отдаются WebView через
 * перехват https://tush.local/files/...
 */
public class MainActivity extends Activity {
    private WebView webView;
    private volatile boolean readerActive;
    private String pendingImportCallback;
    private String pendingBackupCallback;
    private File pendingInstallApk;

    /** Все фоновые bridge-задачи — в ограниченный пул, а не поток на вызов. */
    private final ExecutorService executor = Executors.newFixedThreadPool(5);
    /** Главы, которые прямо сейчас качаются (дедуп downloadChapter). */
    private final ConcurrentHashMap<String, Boolean> activeDownloads =
            new ConcurrentHashMap<>();
    private final AtomicBoolean updateBusy = new AtomicBoolean(false);
    private final AtomicBoolean installBusy = new AtomicBoolean(false);

    /** Манифест обновлений в Google Drive Максима; заполняется после первой заливки. */
    private static final String UPDATE_MANIFEST_URL =
            "https://drive.usercontent.google.com/download?id=12sLfTu9QiHHh8jnjQZXaip5fwy7EEj8r&export=download&confirm=t";

    /** Точный хост Supabase-проекта Максима (аккаунты/синхронизация). */
    private static final String SUPABASE_HOST = "juqwksdlxzhhyydudkek.supabase.co";

    private static final String UA = "TushReader/1.0 (Android)";
    private static final String BROWSER_UA =
            "Mozilla/5.0 (Linux; Android 13; Redmi Note 10S) AppleWebKit/537.36 "
                    + "(KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36";

    // TODO: script-src 'unsafe-inline' нужен только из-за inline-обработчиков
    // onerror=/onclick= в app.js. Как только они убраны — оставить 'self'.
    // style-src 'unsafe-inline' — из-за style="..." в разметке app.js.
    private static final String CSP =
            "default-src 'self'; "
                    + "script-src 'self' 'unsafe-inline'; "
                    + "style-src 'self' 'unsafe-inline'; "
                    + "img-src 'self' https: data: blob:; "
                    + "font-src 'self' data:; "
                    + "connect-src 'self' https:; "
                    + "media-src 'self' https: data: blob:; "
                    + "object-src 'none'; base-uri 'none'; "
                    + "form-action 'none'; frame-src 'none'";

    private interface HostCheck {
        boolean allowed(String host);
    }

    // Анонимные классы, не method references: javac с bootclasspath
    // android.jar лямбды не тянет (нет LambdaMetafactory в стабе).
    private static final HostCheck SOURCE_HOSTS = new HostCheck() {
        @Override public boolean allowed(String host) { return isSourceHost(host); }
    };
    private static final HostCheck IMAGE_HOSTS = new HostCheck() {
        @Override public boolean allowed(String host) { return isImageHost(host); }
    };
    private static final HostCheck DRIVE_HOSTS = new HostCheck() {
        @Override public boolean allowed(String host) { return isDriveHost(host); }
    };
    private static final HostCheck API_HOSTS = new HostCheck() {
        @Override public boolean allowed(String host) { return isApiHost(host); }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (savedInstanceState != null) {
            pendingImportCallback =
                    savedInstanceState.getString("pendingImportCallback");
            pendingBackupCallback =
                    savedInstanceState.getString("pendingBackupCallback");
        }
        webView = new WebView(this);
        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setAllowFileAccessFromFileURLs(false);
        s.setAllowUniversalAccessFromFileURLs(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setTextZoom(100);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        webView.setWebChromeClient(new WebChromeClient());
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view,
                    WebResourceRequest request) {
                Uri uri = request.getUrl();
                String scheme = uri.getScheme();
                String host = uri.getHost();
                int port = uri.getPort();
                if ("https".equals(scheme) && "tush.local".equals(host)
                        && (port == -1 || port == 443)) {
                    return false; // свой интерфейс — грузим внутри
                }
                if ("https".equals(scheme) && host != null) {
                    // Внешние https-ссылки — в браузер, не в WebView с bridge.
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, uri));
                    } catch (Exception ignored) {}
                }
                return true; // всё остальное (http, javascript:, file:, ...) — блок
            }

            @Override
            public void onPageStarted(WebView view, String url,
                    android.graphics.Bitmap favicon) {
                setReaderActiveUi(false);
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view,
                    WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (!"GET".equals(request.getMethod())) return null;
                if (!"https".equals(uri.getScheme())) return null;
                int port = uri.getPort();
                if (port != -1 && port != 443) return null;
                if (isImageHost(uri.getHost())) {
                    return proxyImage(uri);
                }
                if (!"tush.local".equals(uri.getHost())) return null;
                String path = uri.getPath() == null ? "" : uri.getPath();
                try {
                    if (path.startsWith("/www/")) {
                        if (path.contains("..") || path.contains("\\")) {
                            return notFound();
                        }
                        String asset = path.substring(1);
                        InputStream in = getAssets().open(asset);
                        return localResponse(mime(path), "utf-8", in);
                    }
                    if (path.startsWith("/files/")) {
                        String rel = path.substring("/files/".length());
                        if (!rel.startsWith("chapters/")
                                && !rel.startsWith("imports/")) {
                            return notFound();
                        }
                        File root = getFilesDir();
                        File file = new File(root, rel);
                        String canonRoot = root.getCanonicalPath();
                        String canonFile = file.getCanonicalPath();
                        if (!canonFile.startsWith(canonRoot + File.separator)
                                || !file.isFile()) {
                            return notFound();
                        }
                        return localResponse(mime(path), null,
                                new FileInputStream(file));
                    }
                } catch (Exception e) {
                    return notFound();
                }
                return null;
            }
        });
        webView.addJavascriptInterface(new Bridge(), "Android");
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        setContentView(webView);
        boolean restored = false;
        if (savedInstanceState != null) {
            restored = webView.restoreState(savedInstanceState) != null;
        }
        if (!restored) {
            webView.loadUrl("https://tush.local/www/index.html");
        }
        executor.execute(new Runnable() {
            @Override public void run() { cleanupStaleTemp(); }
        });
    }

    /** Остатки прерванных скачиваний/импортов после краша или убийства процесса. */
    private void cleanupStaleTemp() {
        try {
            File chapters = new File(getFilesDir(), "chapters");
            File[] kids = chapters.listFiles();
            if (kids != null) {
                for (File k : kids) {
                    String name = k.getName();
                    if (name.startsWith(".tmp-") || name.startsWith(".old-")) {
                        deleteRecursively(k);
                    }
                }
            }
            File cache = getCacheDir();
            File[] cacheKids = cache.listFiles();
            if (cacheKids != null) {
                long cutoff = System.currentTimeMillis() - 10 * 60 * 1000L;
                for (File k : cacheKids) {
                    String name = k.getName();
                    if ((name.startsWith("import-tmp")
                            || name.startsWith("import-staging")
                            || name.endsWith(".part"))
                            && k.lastModified() < cutoff) {
                        deleteRecursively(k);
                    }
                }
            }
        } catch (Exception ignored) {}
    }

    private WebResourceResponse localResponse(String mimeType, String encoding,
            InputStream in) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Content-Security-Policy", CSP);
        headers.put("X-Content-Type-Options", "nosniff");
        return new WebResourceResponse(mimeType, encoding, 200, "OK", headers, in);
    }

    private WebResourceResponse notFound() {
        Map<String, String> headers = new HashMap<>();
        headers.put("Content-Security-Policy", CSP);
        headers.put("X-Content-Type-Options", "nosniff");
        return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found",
                headers, new ByteArrayInputStream(new byte[0]));
    }

    private String mime(String path) {
        String p = path.toLowerCase(Locale.US);
        if (p.endsWith(".html")) return "text/html";
        if (p.endsWith(".css")) return "text/css";
        if (p.endsWith(".js")) return "application/javascript";
        if (p.endsWith(".json")) return "application/json";
        if (p.endsWith(".png")) return "image/png";
        if (p.endsWith(".jpg") || p.endsWith(".jpeg")) return "image/jpeg";
        if (p.endsWith(".webp")) return "image/webp";
        if (p.endsWith(".gif")) return "image/gif";
        if (p.endsWith(".avif")) return "image/avif";
        if (p.endsWith(".svg")) return "image/svg+xml";
        return "application/octet-stream";
    }

    private void jsCallback(String fn, String callbackId, String payload) {
        if (callbackId == null) return;
        final String js = "window." + fn + " && window." + fn + "("
                + JSONObject.quote(callbackId) + "," + JSONObject.quote(payload) + ")";
        runOnUiThread(new Runnable() {
            @Override public void run() {
                if (webView != null) webView.evaluateJavascript(js, null);
            }
        });
    }

    private void jsCall(String js) {
        final String code = js;
        runOnUiThread(new Runnable() {
            @Override public void run() {
                if (webView != null) webView.evaluateJavascript(code, null);
            }
        });
    }

    /** Заголовки, которые ждут источники: MangaLib без Referer/Site-Id
     *  отдаёт 403 DDoS-Guard и 404, ReManga/Comick/Madara — браузерный UA. */
    private void applySourceHeaders(HttpURLConnection conn, String host) {
        if (host == null) host = "";
        if (host.equals("api.cdnlibs.org") || host.equals("api2.mangalib.me")
                || host.endsWith(".cdnlibs.org")
                || host.endsWith(".cdnrulib.link")) {
            conn.setRequestProperty("User-Agent", BROWSER_UA);
            conn.setRequestProperty("Referer", "https://mangalib.me/");
            conn.setRequestProperty("Origin", "https://mangalib.me");
            conn.setRequestProperty("Site-Id", "1");
            conn.setRequestProperty("Accept", "application/json");
        } else if (host.equals("api.remanga.org") || host.endsWith(".reimg.org")
                || host.endsWith(".reimg2.org")) {
            conn.setRequestProperty("User-Agent", BROWSER_UA);
            conn.setRequestProperty("Referer", "https://remanga.org/");
            conn.setRequestProperty("Accept", "application/json");
        } else if (host.equals("api.senkuro.com") || host.endsWith(".senkuro.org")
                || host.endsWith(".senkuro.net")) {
            conn.setRequestProperty("User-Agent", BROWSER_UA);
            conn.setRequestProperty("Referer", "https://senkuro.com/");
            conn.setRequestProperty("Origin", "https://senkuro.com");
            conn.setRequestProperty("Accept", "application/json");
        } else if (host.equals("api.comick.dev") || host.endsWith(".comick.pictures")) {
            conn.setRequestProperty("User-Agent",
                    "Tachiyomi " + BROWSER_UA);
            conn.setRequestProperty("Referer", "https://comick.dev/");
        } else if (isMadaraHost(host)) {
            conn.setRequestProperty("User-Agent", BROWSER_UA);
            conn.setRequestProperty("Referer", "https://" + host + "/");
            conn.setRequestProperty("Accept",
                    "text/html,application/xhtml+xml,application/json");
        } else {
            conn.setRequestProperty("User-Agent", UA);
            conn.setRequestProperty("Referer", "https://mangadex.org/");
        }
    }

    private static boolean isMadaraHost(String host) {
        return host != null && (host.equals("www.mangaread.org")
                || host.equals("mangaread.org")
                || host.equals("manhuaplus.com")
                || host.equals("www.manhuaplus.com")
                || host.equals("www.zazamanga.com")
                || host.equals("zazamanga.com"));
    }

    /** Хосты картинок источников: только они ходят через прокси/скачивание. */
    private static boolean isImageHost(String host) {
        if (host == null) return false;
        return host.equals("uploads.mangadex.org")
                || host.endsWith(".mangadex.network")
                || host.endsWith(".cdnlibs.org")
                || host.endsWith(".cdnrulib.link")
                || host.endsWith(".reimg.org")
                || host.endsWith(".reimg2.org")
                || host.endsWith(".comick.pictures")
                || host.endsWith(".senkuro.org")
                || host.endsWith(".senkuro.net")
                || isMadaraHost(host);
    }

    /** Хосты API/HTML источников для fetchText. */
    private static boolean isSourceHost(String host) {
        if (host == null) return false;
        return host.equals("api.mangadex.org")
                || host.equals("api.cdnlibs.org")
                || host.equals("api2.mangalib.me")
                || host.equals("api.remanga.org")
                || host.equals("api.comick.dev")
                || isMadaraHost(host);
    }

    /** Хосты Google Drive для манифеста и APK обновления. */
    private static boolean isDriveHost(String host) {
        return "drive.usercontent.google.com".equals(host)
                || "drive.google.com".equals(host);
    }

    /** Хосты httpRequest: точный Supabase-проект и Senkuro API. */
    private static boolean isApiHost(String host) {
        return SUPABASE_HOST.equals(host) || "api.senkuro.com".equals(host);
    }

    /**
     * Проверка URL перед запросом и на каждом редиректе: только https
     * (http для whitelisted хоста апгрейдится — ZazaManga 301-ит на http),
     * хост из whitelist, порт 443/-1, без userinfo.
     */
    private static URL validateUrl(String url, HostCheck check) throws Exception {
        URL u = new URL(url);
        if ("http".equals(u.getProtocol()) && check.allowed(u.getHost())) {
            int port = u.getPort() == 80 ? -1 : u.getPort();
            u = new URL("https", u.getHost(), port, u.getFile());
        }
        int port = u.getPort();
        if (!"https".equals(u.getProtocol()) || u.getHost() == null
                || !check.allowed(u.getHost())
                || (port != -1 && port != 443)
                || u.getUserInfo() != null) {
            throw new Exception("host not allowed");
        }
        return u;
    }

    /**
     * Ручной цикл редиректов (≤5): whitelist проверяется на каждом шаге,
     * Authorization/apikey срезаются при смене хоста. Возвращает соединение
     * с уже запрошенным кодом ответа; тело читает и закрывает вызывающий.
     */
    private HttpURLConnection openWithRedirects(String url, HostCheck check,
            String method, byte[] body, Map<String, String> extraHeaders,
            boolean sourceHeaders, int connectTimeout, int readTimeout)
            throws Exception {
        String current = url;
        String currentMethod = method;
        byte[] currentBody = body;
        String originalHost = null;
        for (int hop = 0; hop <= 5; hop++) {
            URL u = validateUrl(current, check);
            if (originalHost == null) originalHost = u.getHost();
            boolean sameHost = originalHost.equals(u.getHost());
            HttpURLConnection conn = (HttpURLConnection) u.openConnection();
            conn.setConnectTimeout(connectTimeout);
            conn.setReadTimeout(readTimeout);
            conn.setInstanceFollowRedirects(false);
            conn.setRequestMethod(currentMethod);
            if (sourceHeaders) {
                applySourceHeaders(conn, u.getHost());
            } else {
                conn.setRequestProperty("User-Agent", UA);
            }
            if (extraHeaders != null) {
                for (Map.Entry<String, String> e : extraHeaders.entrySet()) {
                    String lk = e.getKey().toLowerCase(Locale.US);
                    if (!sameHost && (lk.equals("authorization")
                            || lk.equals("apikey"))) {
                        continue; // секреты не уезжают на чужой хост
                    }
                    conn.setRequestProperty(e.getKey(), e.getValue());
                }
            }
            if (currentBody != null && currentBody.length > 0
                    && !"GET".equals(currentMethod)
                    && !"HEAD".equals(currentMethod)) {
                conn.setDoOutput(true);
                conn.setFixedLengthStreamingMode(currentBody.length);
                try (OutputStream out = conn.getOutputStream()) {
                    out.write(currentBody);
                }
            }
            int code = conn.getResponseCode();
            boolean redirect = code == 301 || code == 302 || code == 303
                    || code == 307 || code == 308;
            String location = conn.getHeaderField("Location");
            if (!redirect || location == null || location.isEmpty()) {
                return conn;
            }
            conn.disconnect();
            if (hop == 5) throw new Exception("too many redirects");
            current = new URL(u, location).toString();
            if (code == 303 || ((code == 301 || code == 302)
                    && "POST".equals(currentMethod))) {
                currentMethod = "GET";
                currentBody = null;
            }
        }
        throw new Exception("too many redirects");
    }

    private String httpGetText(String url, HostCheck check) throws Exception {
        HttpURLConnection conn = openWithRedirects(url, check, "GET", null, null,
                true, 10000, 20000);
        try {
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) throw new Exception("HTTP " + code);
            if (conn.getContentLengthLong() > 16L * 1024 * 1024) {
                throw new Exception("too-large");
            }
            try (InputStream in = conn.getInputStream()) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buf = new byte[16384];
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    if (out.size() > 16 * 1024 * 1024) {
                        throw new Exception("too-large");
                    }
                }
                return new String(out.toByteArray(), StandardCharsets.UTF_8);
            }
        } finally {
            conn.disconnect();
        }
    }

    private int currentVersionCode() {
        try {
            PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
            return (int) (Build.VERSION.SDK_INT >= 28
                    ? info.getLongVersionCode() : info.versionCode);
        } catch (Exception e) {
            return 0;
        }
    }

    private static boolean safeId(String id) {
        return id != null && id.matches("[A-Za-z0-9][A-Za-z0-9-]{2,80}");
    }

    /**
     * ID главы в имя папки: читаемый префикс + SHA-256 от полного id,
     * чтобы "lib:a:1" и "lib_a_1" не сталкивались в одной папке.
     */
    private static String storageId(String chapterId) {
        String cleaned = chapterId.replaceAll("[^A-Za-z0-9_-]", "_");
        if (cleaned.length() > 48) cleaned = cleaned.substring(0, 48);
        return cleaned + "-" + sha256Hex(chapterId).substring(0, 32);
    }

    /** Старый алгоритм имени папки (до аудита) — для миграции скачанного. */
    private static String legacyStorageId(String chapterId) {
        if (chapterId == null) return "";
        String cleaned = chapterId.replaceAll("[^A-Za-z0-9_-]", "_");
        if (cleaned.length() > 140) {
            cleaned = cleaned.substring(0, 100) + "_"
                    + Integer.toHexString(chapterId.hashCode());
        }
        return cleaned;
    }

    private static boolean validChapterId(String chapterId) {
        return chapterId != null && chapterId.length() >= 3
                && chapterId.length() <= 200
                && !chapterId.contains("/") && !chapterId.contains("..");
    }

    private File chapterDir(String chapterId) {
        return new File(new File(getFilesDir(), "chapters"), storageId(chapterId));
    }

    private File legacyChapterDir(String chapterId) {
        return new File(new File(getFilesDir(), "chapters"),
                legacyStorageId(chapterId));
    }

    /**
     * Папка главы для чтения: новая, а если там пусто и есть старая —
     * переименовываем старую в новую (миграция), при неудаче читаем старую.
     */
    private File resolveChapterDir(String chapterId) {
        File dir = chapterDir(chapterId);
        if (!sortedPages(dir).isEmpty()) return dir;
        File legacy = legacyChapterDir(chapterId);
        if (!legacy.getName().equals(dir.getName())
                && !sortedPages(legacy).isEmpty()) {
            if (!dir.exists() && legacy.renameTo(dir)) return dir;
            return legacy;
        }
        return dir;
    }

    private List<File> sortedPages(File dir) {
        List<File> pages = new ArrayList<>();
        File[] files = dir.listFiles();
        if (files != null) {
            for (File f : files) {
                if (f.isFile() && f.length() > 0 && !f.getName().endsWith(".part")) {
                    pages.add(f);
                }
            }
        }
        Collections.sort(pages, new Comparator<File>() {
            @Override public int compare(File a, File b) {
                return naturalCompare(a.getName(), b.getName());
            }
        });
        return pages;
    }

    private static int naturalCompare(String a, String b) {
        int i = 0, j = 0;
        while (i < a.length() && j < b.length()) {
            char ca = a.charAt(i), cb = b.charAt(j);
            if (Character.isDigit(ca) && Character.isDigit(cb)) {
                int i2 = i, j2 = j;
                while (i2 < a.length() && Character.isDigit(a.charAt(i2))) i2++;
                while (j2 < b.length() && Character.isDigit(b.charAt(j2))) j2++;
                String na = a.substring(i, i2).replaceFirst("^0+(?!$)", "");
                String nb = b.substring(j, j2).replaceFirst("^0+(?!$)", "");
                if (na.length() != nb.length()) return na.length() - nb.length();
                int c = na.compareTo(nb);
                if (c != 0) return c;
                i = i2; j = j2;
            } else {
                int c = Character.toLowerCase(ca) - Character.toLowerCase(cb);
                if (c != 0) return c;
                i++; j++;
            }
        }
        return a.length() - b.length();
    }

    private JSONArray pageUrls(String kind, String id, List<File> pages) {
        JSONArray arr = new JSONArray();
        for (File f : pages) {
            arr.put("https://tush.local/files/" + kind + "/" + id + "/" + f.getName());
        }
        return arr;
    }

    private long dirSize(File dir) {
        long total = 0;
        File[] files = dir.listFiles();
        if (files == null) return 0;
        for (File f : files) {
            total += f.isDirectory() ? dirSize(f) : f.length();
        }
        return total;
    }

    private void deleteRecursively(File file) {
        if (file.isDirectory()) {
            File[] kids = file.listFiles();
            if (kids != null) for (File k : kids) deleteRecursively(k);
        }
        file.delete();
    }

    /** Картинки источников через нативный прокси с кэшем: WebView с чужим
     *  referer получает антибот-заглушки (MangaDex, MangaLib, ReManga),
     *  а нативный запрос с правильным Referer проходит. */
    private WebResourceResponse proxyImage(Uri uri) {
        File part = null;
        try {
            String url = uri.toString();
            String ext = imageExt(uri.getPath());
            File dir = new File(getFilesDir(), "imgcache");
            if (!dir.exists()) dir.mkdirs();
            File cached = new File(dir, sha256Hex(url) + ext);
            if (cached.exists() && cached.length() > 0 && !isImageFile(cached)) {
                cached.delete(); // битый кэш — перекачать
            }
            if (!cached.exists() || cached.length() == 0) {
                part = new File(dir, cached.getName() + "."
                        + UUID.randomUUID().toString() + ".part");
                downloadWithMirror(url, part);
                if (!isImageFile(part)) {
                    part.delete();
                    part = null;
                    return null;
                }
                if (!part.renameTo(cached)) {
                    // Параллельный запрос мог уже положить тот же файл.
                    part.delete();
                    part = null;
                    if (!cached.exists() || cached.length() == 0) return null;
                } else {
                    part = null;
                }
                pruneImageCache(dir);
            }
            return new WebResourceResponse(mime(cached.getName()), null,
                    new FileInputStream(cached));
        } catch (Exception e) {
            if (part != null) part.delete();
            return null;
        }
    }

    /** Расширение картинки из пути URL — только из whitelist, иначе .jpg. */
    private static String imageExt(String path) {
        if (path == null) return ".jpg";
        String p = path.toLowerCase(Locale.US);
        int dot = p.lastIndexOf('.');
        if (dot >= 0) {
            String ext = p.substring(dot);
            if (ext.equals(".jpg") || ext.equals(".jpeg") || ext.equals(".png")
                    || ext.equals(".webp") || ext.equals(".gif")
                    || ext.equals(".avif")) {
                return ext;
            }
        }
        return ".jpg";
    }

    /** Кэш картинок не должен съесть телефон: потолок ~400 МБ, старые первыми.
     *  Свежие .part (<10 мин) не трогаем — их прямо сейчас качают. */
    private void pruneImageCache(File dir) {
        try {
            if (dirSize(dir) < 400L * 1024 * 1024) return;
            File[] files = dir.listFiles();
            if (files == null) return;
            java.util.Arrays.sort(files, new Comparator<File>() {
                @Override public int compare(File a, File b) {
                    return Long.compare(a.lastModified(), b.lastModified());
                }
            });
            long cutoff = System.currentTimeMillis() - 10 * 60 * 1000L;
            long size = dirSize(dir);
            for (File f : files) {
                if (size < 300L * 1024 * 1024) break;
                if (f.getName().endsWith(".part")
                        && f.lastModified() > cutoff) {
                    continue;
                }
                size -= f.length();
                f.delete();
            }
        } catch (Exception ignored) {}
    }

    /** Зеркальные CDN: MangaLib img3.cdnlibs.org <-> img3.cdnrulib.link,
     *  ReManga *.reimg.org <-> *.reimg2.org. */
    private void downloadWithMirror(String url, File out) throws Exception {
        try {
            downloadTo(url, out);
        } catch (Exception first) {
            String mirror = mirrorUrl(url);
            if (mirror == null) throw first;
            downloadTo(mirror, out);
        }
    }

    private String mirrorUrl(String url) {
        try {
            URL u = new URL(url);
            String host = u.getHost();
            String swapped = null;
            if (host.equals("img3.cdnlibs.org")) swapped = "img3.cdnrulib.link";
            else if (host.equals("img3.cdnrulib.link")) swapped = "img3.cdnlibs.org";
            else if (host.endsWith(".reimg.org")) {
                swapped = host.substring(0, host.length() - ".reimg.org".length())
                        + ".reimg2.org";
            } else if (host.endsWith(".reimg2.org")) {
                swapped = host.substring(0, host.length() - ".reimg2.org".length())
                        + ".reimg.org";
            }
            if (swapped == null) return null;
            return new URL(u.getProtocol(), swapped, u.getFile()).toString();
        } catch (Exception e) {
            return null;
        }
    }

    private boolean isImageFile(File file) {
        try (InputStream in = new FileInputStream(file)) {
            byte[] magic = new byte[12];
            int n = in.read(magic);
            if (n < 4) return false;
            boolean jpeg = (magic[0] & 0xFF) == 0xFF && (magic[1] & 0xFF) == 0xD8
                    && (magic[2] & 0xFF) == 0xFF;
            boolean png = (magic[0] & 0xFF) == 0x89 && magic[1] == 'P'
                    && magic[2] == 'N' && magic[3] == 'G';
            boolean webp = n >= 12 && magic[0] == 'R' && magic[1] == 'I'
                    && magic[2] == 'F' && magic[3] == 'F'
                    && magic[8] == 'W' && magic[9] == 'E'
                    && magic[10] == 'B' && magic[11] == 'P';
            boolean gif = magic[0] == 'G' && magic[1] == 'I'
                    && magic[2] == 'F' && magic[3] == '8';
            boolean avif = n >= 12 && magic[4] == 'f' && magic[5] == 't'
                    && magic[6] == 'y' && magic[7] == 'p'
                    && magic[8] == 'a' && magic[9] == 'v'
                    && magic[10] == 'i' && (magic[11] == 'f' || magic[11] == 's');
            return jpeg || png || webp || gif || avif;
        } catch (Exception e) {
            return false;
        }
    }

    private static String sha256Hex(String text) {
        try {
            java.security.MessageDigest digest =
                    java.security.MessageDigest.getInstance("SHA-256");
            byte[] hash = digest.digest(text.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            for (byte b : hash) sb.append(String.format(Locale.US, "%02x", b));
            return sb.toString();
        } catch (Exception e) {
            return Integer.toHexString(text.hashCode());
        }
    }

    public class Bridge {
        /** Активен ли VPN: российские источники (MangaLib, ReManga)
         *  режут зарубежные IP, интерфейс предупреждает об этом. */
        @JavascriptInterface
        public boolean isVpn() {
            try {
                ConnectivityManager cm = (ConnectivityManager)
                        getSystemService(CONNECTIVITY_SERVICE);
                Network network = cm.getActiveNetwork();
                if (network == null) return false;
                NetworkCapabilities caps = cm.getNetworkCapabilities(network);
                return caps != null && caps.hasTransport(
                        NetworkCapabilities.TRANSPORT_VPN);
            } catch (Exception e) {
                return false;
            }
        }

        /** Запросы к API/HTML источников белым списком хостов (обход CORS). */
        @JavascriptInterface
        public void fetchText(final String url, final String callbackId) {
            executor.execute(new Runnable() {
                @Override public void run() {
                    String payload;
                    try {
                        JSONObject o = new JSONObject();
                        o.put("ok", true);
                        o.put("text", httpGetText(url,
                                SOURCE_HOSTS));
                        payload = o.toString();
                    } catch (Exception e) {
                        payload = errorJson(e);
                    }
                    jsCallback("__nativeFetch", callbackId, payload);
                }
            });
        }

        /**
         * Скачивает страницы главы в filesDir/chapters/<id>/ для офлайна.
         * Сначала всё в tmp-папку, потом атомарная замена: частичная глава
         * не считается скачанной, старые страницы не остаются. Целые
         * страницы из уже скачанной главы переиспользуются.
         */
        @JavascriptInterface
        public void downloadChapter(final String chapterId, final String urlsJson,
                final String callbackId) {
            executor.execute(new Runnable() {
                @Override public void run() {
                    String payload;
                    File tmpDir = null;
                    boolean claimed = false;
                    try {
                        if (!validChapterId(chapterId)) throw new Exception("bad id");
                        if (activeDownloads.putIfAbsent(chapterId, Boolean.TRUE)
                                != null) {
                            throw new Exception("busy");
                        }
                        claimed = true;
                        JSONArray urls = new JSONArray(urlsJson);
                        int total = urls.length();
                        if (total == 0) throw new Exception("no-pages");
                        if (total > 500) throw new Exception("too-large");
                        File chaptersRoot = new File(getFilesDir(), "chapters");
                        if (!chaptersRoot.exists()) chaptersRoot.mkdirs();
                        File existing = resolveChapterDir(chapterId);
                        tmpDir = new File(chaptersRoot, ".tmp-"
                                + storageId(chapterId) + "-"
                                + UUID.randomUUID().toString());
                        if (!tmpDir.mkdirs()) throw new Exception("network");
                        long totalBytes = 0;
                        for (int i = 0; i < total; i++) {
                            String url = urls.getString(i);
                            URL u = validateUrl(url, IMAGE_HOSTS);
                            String ext = imageExt(u.getPath());
                            String name = String.format(Locale.US, "%04d%s",
                                    i + 1, ext);
                            File out = new File(tmpDir, name);
                            File reuse = new File(existing, name);
                            if (reuse.isFile() && reuse.length() > 0
                                    && isImageFile(reuse)) {
                                copyFile(reuse, out);
                            } else {
                                File part = new File(tmpDir, name + "."
                                        + UUID.randomUUID().toString() + ".part");
                                try {
                                    downloadWithMirror(url, part);
                                    if (!isImageFile(part)) {
                                        throw new Exception("not an image");
                                    }
                                    if (!part.renameTo(out)) {
                                        throw new Exception("network");
                                    }
                                } finally {
                                    if (part.exists()) part.delete();
                                }
                            }
                            totalBytes += out.length();
                            if (totalBytes > 600L * 1024 * 1024) {
                                throw new Exception("too-large");
                            }
                            jsCall("window.__dlProgress && window.__dlProgress("
                                    + JSONObject.quote(chapterId) + "," + (i + 1)
                                    + "," + total + ")");
                        }
                        File dir = chapterDir(chapterId);
                        File oldDir = null;
                        if (dir.exists()) {
                            oldDir = new File(chaptersRoot, ".old-"
                                    + UUID.randomUUID().toString());
                            if (!dir.renameTo(oldDir)) oldDir = null;
                        }
                        if (!tmpDir.renameTo(dir)) {
                            if (oldDir != null) oldDir.renameTo(dir);
                            throw new Exception("network");
                        }
                        tmpDir = null; // теперь это сама глава
                        if (oldDir != null) deleteRecursively(oldDir);
                        File legacy = legacyChapterDir(chapterId);
                        if (!legacy.getName().equals(dir.getName())
                                && legacy.exists()) {
                            deleteRecursively(legacy);
                        }
                        List<File> pages = sortedPages(dir);
                        JSONObject o = new JSONObject();
                        o.put("ok", true);
                        o.put("pages", pageUrls("chapters",
                                storageId(chapterId), pages));
                        o.put("size", dirSize(dir));
                        payload = o.toString();
                    } catch (Exception e) {
                        payload = errorJson(e);
                    } finally {
                        if (tmpDir != null) deleteRecursively(tmpDir);
                        if (claimed) activeDownloads.remove(chapterId);
                    }
                    jsCallback("__nativeFetch", callbackId, payload);
                }
            });
        }

        @JavascriptInterface
        public void localPages(final String chapterId, final String callbackId) {
            executor.execute(new Runnable() {
                @Override public void run() {
                    String payload;
                    try {
                        if (!validChapterId(chapterId)) throw new Exception("bad id");
                        File dir = resolveChapterDir(chapterId);
                        List<File> pages = sortedPages(dir);
                        JSONObject o = new JSONObject();
                        o.put("ok", true);
                        o.put("pages", pageUrls("chapters", dir.getName(), pages));
                        o.put("size", dirSize(dir));
                        payload = o.toString();
                    } catch (Exception e) {
                        payload = errorJson(e);
                    }
                    jsCallback("__nativeFetch", callbackId, payload);
                }
            });
        }

        /**
         * Синхронно (контракт JS без callback): возврат только после
         * удаления, иначе гонка с повторным скачиванием той же главы.
         * Удаляет и новую, и старую (legacy) папку.
         */
        @JavascriptInterface
        public void deleteChapter(String chapterId) {
            if (!validChapterId(chapterId)) return;
            deleteRecursively(chapterDir(chapterId));
            File legacy = legacyChapterDir(chapterId);
            if (!legacy.getName().equals(storageId(chapterId))) {
                deleteRecursively(legacy);
            }
        }

        @JavascriptInterface
        public void deleteImport(String importId) {
            if (safeId(importId)) {
                deleteRecursively(new File(new File(getFilesDir(), "imports"), importId));
            }
        }

        @JavascriptInterface
        public void storageInfo(final String callbackId) {
            executor.execute(new Runnable() {
                @Override public void run() {
                    try {
                        JSONObject o = new JSONObject();
                        o.put("ok", true);
                        o.put("chapters", dirSize(new File(getFilesDir(), "chapters")));
                        o.put("imports", dirSize(new File(getFilesDir(), "imports")));
                        o.put("imgcache", dirSize(new File(getFilesDir(), "imgcache")));
                        jsCallback("__nativeFetch", callbackId, o.toString());
                    } catch (Exception e) {
                        jsCallback("__nativeFetch", callbackId, errorJson(e));
                    }
                }
            });
        }

        /** Импорт CBZ/ZIP/PDF/картинки через системный выбор файла. */
        @JavascriptInterface
        public void importFile(final String callbackId) {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    if (pendingImportCallback != null) {
                        jsCallback("__nativeFetch", callbackId,
                                "{\"ok\":false,\"error\":\"busy\"}");
                        return;
                    }
                    pendingImportCallback = callbackId;
                    Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    intent.setType("*/*");
                    String[] mimes = {
                        "application/zip", "application/x-cbz",
                        "application/vnd.comicbook+zip", "application/pdf",
                        "image/*", "application/octet-stream"
                    };
                    intent.putExtra(Intent.EXTRA_MIME_TYPES, mimes);
                    try {
                        startActivityForResult(intent, 43);
                    } catch (Exception e) {
                        pendingImportCallback = null;
                        jsCallback("__nativeFetch", callbackId, errorJson(e));
                    }
                }
            });
        }

        @JavascriptInterface
        public void openUrl(String url) {
            if (url == null || !url.startsWith("https://")) return;
            final String target = url;
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(target)));
                    } catch (Exception ignored) {}
                }
            });
        }

        @JavascriptInterface
        public void shareText(final String title, final String text) {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    try {
                        Intent intent = new Intent(Intent.ACTION_SEND);
                        intent.setType("text/plain");
                        intent.putExtra(Intent.EXTRA_SUBJECT, title);
                        intent.putExtra(Intent.EXTRA_TEXT, text);
                        startActivity(Intent.createChooser(intent, title));
                    } catch (Exception ignored) {}
                }
            });
        }

        /**
         * Универсальный HTTPS-запрос к Supabase (аккаунты и синхронизация)
         * и Senkuro. Хосты — точный whitelist, заголовки — белым списком,
         * редиректы проверяются на каждом шаге, секреты срезаются при
         * смене хоста. Ответ: {ok, status, text}.
         */
        @JavascriptInterface
        public void httpRequest(final String method, final String url,
                final String headersJson, final String body,
                final String callbackId) {
            executor.execute(new Runnable() {
                @Override public void run() {
                    String payload;
                    try {
                        URL u = validateUrl(url, API_HOSTS);
                        boolean senkuro = "api.senkuro.com".equals(u.getHost());
                        String m = method == null ? "GET" : method.toUpperCase(Locale.US);
                        if (!m.equals("GET") && !m.equals("POST") && !m.equals("PATCH")
                                && !m.equals("PUT") && !m.equals("DELETE")) {
                            throw new Exception("method not allowed");
                        }
                        Map<String, String> headers = new LinkedHashMap<>();
                        if (headersJson != null && !headersJson.isEmpty()) {
                            JSONObject parsed = new JSONObject(headersJson);
                            java.util.Iterator<String> keys = parsed.keys();
                            while (keys.hasNext()) {
                                String key = keys.next();
                                String lk = key.toLowerCase(Locale.US);
                                boolean allowed = senkuro
                                        ? lk.equals("content-type")
                                        : (lk.equals("apikey")
                                                || lk.equals("authorization")
                                                || lk.equals("content-type")
                                                || lk.equals("prefer"));
                                if (allowed) {
                                    headers.put(key, parsed.optString(key, ""));
                                }
                            }
                        }
                        byte[] bodyBytes = null;
                        if (body != null && !body.isEmpty() && !m.equals("GET")) {
                            bodyBytes = body.getBytes(StandardCharsets.UTF_8);
                            if (bodyBytes.length > 8 * 1024 * 1024) {
                                throw new Exception("too-large");
                            }
                        }
                        HttpURLConnection conn = openWithRedirects(url,
                                API_HOSTS, m, bodyBytes, headers,
                                senkuro, 10000, 25000);
                        try {
                            int code = conn.getResponseCode();
                            InputStream in = code >= 400
                                    ? conn.getErrorStream() : conn.getInputStream();
                            String text = "";
                            if (in != null) {
                                try (InputStream stream = in) {
                                    ByteArrayOutputStream out =
                                            new ByteArrayOutputStream();
                                    byte[] buf = new byte[16384];
                                    int n;
                                    while ((n = stream.read(buf)) > 0) {
                                        out.write(buf, 0, n);
                                        if (out.size() > 16 * 1024 * 1024) {
                                            throw new Exception("too-large");
                                        }
                                    }
                                    text = new String(out.toByteArray(),
                                            StandardCharsets.UTF_8);
                                }
                            }
                            JSONObject o = new JSONObject();
                            o.put("ok", true);
                            o.put("status", code);
                            o.put("text", text);
                            payload = o.toString();
                        } finally {
                            conn.disconnect();
                        }
                    } catch (Exception e) {
                        payload = errorJson(e);
                    }
                    jsCallback("__nativeFetch", callbackId, payload);
                }
            });
        }

        /** Выбор файла резервной копии (JSON) для восстановления. */
        @JavascriptInterface
        public void pickBackupFile(final String callbackId) {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    if (pendingBackupCallback != null) {
                        jsCallback("__nativeFetch", callbackId,
                                "{\"ok\":false,\"error\":\"busy\"}");
                        return;
                    }
                    pendingBackupCallback = callbackId;
                    Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    intent.setType("*/*");
                    try {
                        startActivityForResult(intent, 44);
                    } catch (Exception e) {
                        pendingBackupCallback = null;
                        jsCallback("__nativeFetch", callbackId, errorJson(e));
                    }
                }
            });
        }

        /** Поделиться страницей картинкой (локальной или с MangaDex CDN). */
        @JavascriptInterface
        public void sharePageImage(final String src, final String title,
                final String callbackId) {
            executor.execute(new Runnable() {
                @Override public void run() {
                    try {
                        File shared = prepareSharedPage(src);
                        final String name = shared.getName();
                        final String mimeType = mime(name);
                        runOnUiThread(new Runnable() {
                            @Override public void run() {
                                try {
                                    Uri uri = Uri.parse(
                                            "content://com.maxim.tush.apkprovider/"
                                                    + name);
                                    Intent intent = new Intent(Intent.ACTION_SEND);
                                    intent.setType(mimeType);
                                    intent.putExtra(Intent.EXTRA_STREAM, uri);
                                    intent.putExtra(Intent.EXTRA_SUBJECT, title);
                                    intent.addFlags(
                                            Intent.FLAG_GRANT_READ_URI_PERMISSION);
                                    startActivity(Intent.createChooser(intent, title));
                                    JSONObject o = new JSONObject();
                                    o.put("ok", true);
                                    jsCallback("__nativeFetch", callbackId,
                                            o.toString());
                                } catch (Exception e) {
                                    jsCallback("__nativeFetch", callbackId,
                                            errorJson(e));
                                }
                            }
                        });
                    } catch (Exception e) {
                        jsCallback("__nativeFetch", callbackId, errorJson(e));
                    }
                }
            });
        }

        @JavascriptInterface
        public void setReaderActive(boolean active) {
            setReaderActiveUi(active);
        }

        @JavascriptInterface
        public String getVersion() {
            try {
                PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
                return currentVersionCode() + "|" + info.versionName;
            } catch (Exception e) {
                return "0|?";
            }
        }

        @JavascriptInterface
        public void checkUpdate() {
            if (UPDATE_MANIFEST_URL.isEmpty()) {
                sendUpdateResult(updateResult("not_configured"));
                return;
            }
            executor.execute(new Runnable() {
                @Override public void run() {
                    try {
                        JSONObject manifest = new JSONObject(httpGetText(
                                UPDATE_MANIFEST_URL, DRIVE_HOSTS));
                        int remote = manifest.optInt("versionCode", 0);
                        if (remote > currentVersionCode()) {
                            JSONObject o = updateResult("available");
                            o.put("versionName", manifest.optString("versionName", ""));
                            o.put("apkUrl", manifest.optString("apkUrl", ""));
                            o.put("notes", manifest.optString("notes", ""));
                            sendUpdateResult(o);
                        } else {
                            sendUpdateResult(updateResult("latest"));
                        }
                    } catch (Exception e) {
                        JSONObject o = updateResult("error");
                        try { o.put("code", errorCode(e)); } catch (Exception ignored) {}
                        sendUpdateResult(o);
                    }
                }
            });
        }

        @JavascriptInterface
        public void downloadUpdate(final String apkUrl) {
            if (!updateBusy.compareAndSet(false, true)) {
                sendUpdateResult(updateResult("busy"));
                return;
            }
            executor.execute(new Runnable() {
                @Override public void run() {
                    File part = null;
                    try {
                        validateUrl(apkUrl, DRIVE_HOSTS);
                        File dir = new File(getExternalFilesDir(null), "updates");
                        if (!dir.exists()) dir.mkdirs();
                        File apk = new File(dir, "tush-update.apk");
                        part = new File(dir, "tush-update."
                                + UUID.randomUUID().toString() + ".part");
                        HttpURLConnection conn = openWithRedirects(apkUrl,
                                DRIVE_HOSTS, "GET", null, null,
                                false, 15000, 30000);
                        try {
                            int code = conn.getResponseCode();
                            if (code != 200) throw new Exception("HTTP " + code);
                            long total = conn.getContentLengthLong();
                            if (total > 60L * 1024 * 1024) {
                                throw new Exception("too-large");
                            }
                            try (InputStream in = conn.getInputStream();
                                 FileOutputStream out = new FileOutputStream(part)) {
                                byte[] buf = new byte[16384];
                                long done = 0;
                                int n, lastPct = -1;
                                while ((n = in.read(buf)) > 0) {
                                    out.write(buf, 0, n);
                                    done += n;
                                    if (done > 60L * 1024 * 1024) {
                                        throw new Exception("too-large");
                                    }
                                    if (total > 0) {
                                        int pct = (int) (done * 100 / total);
                                        if (pct != lastPct && pct % 5 == 0) {
                                            lastPct = pct;
                                            JSONObject o = updateResult("downloading");
                                            o.put("percent", pct);
                                            sendUpdateResult(o);
                                        }
                                    }
                                }
                            }
                        } finally {
                            conn.disconnect();
                        }
                        validateApk(part);
                        if (apk.exists()) apk.delete();
                        if (!part.renameTo(apk)) throw new Exception("network");
                        part = null;
                        final File toInstall = apk;
                        runOnUiThread(new Runnable() {
                            @Override public void run() { installApk(toInstall); }
                        });
                    } catch (Exception e) {
                        if (part != null) part.delete();
                        JSONObject o = updateResult("error");
                        try { o.put("code", errorCode(e)); } catch (Exception ignored) {}
                        sendUpdateResult(o);
                    } finally {
                        updateBusy.set(false);
                    }
                }
            });
        }
    }

    /** readerActive + FLAG_KEEP_SCREEN_ON только пока открыта читалка. */
    private void setReaderActiveUi(final boolean active) {
        readerActive = active;
        runOnUiThread(new Runnable() {
            @Override public void run() {
                if (active) {
                    getWindow().addFlags(
                            WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                } else {
                    getWindow().clearFlags(
                            WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                }
            }
        });
    }

    /** Скачанный файл обязан быть нашим APK новее установленного. */
    private void validateApk(File apk) throws Exception {
        try (InputStream in = new FileInputStream(apk)) {
            byte[] magic = new byte[4];
            int n = in.read(magic);
            if (n < 4 || magic[0] != 'P' || magic[1] != 'K'
                    || magic[2] != 3 || magic[3] != 4) {
                throw new Exception("bad-apk");
            }
        }
        PackageInfo info = getPackageManager()
                .getPackageArchiveInfo(apk.getAbsolutePath(), 0);
        if (info == null || !"com.maxim.tush".equals(info.packageName)) {
            throw new Exception("bad-apk");
        }
        long vc = Build.VERSION.SDK_INT >= 28
                ? info.getLongVersionCode() : info.versionCode;
        if (vc <= currentVersionCode()) throw new Exception("not-newer");
    }

    /** Копирует/скачивает страницу в cacheDir/shared-page.* для шаринга. */
    private File prepareSharedPage(String src) throws Exception {
        if (src == null || src.isEmpty()) throw new Exception("no page");
        String ext = imageExt(src);
        if (!ext.equals(".jpg") && !ext.equals(".png") && !ext.equals(".webp")) {
            ext = ".jpg"; // ApkProvider отдаёт только эти три имени
        }
        File shared = new File(getCacheDir(), "shared-page" + ext);
        File part = new File(getCacheDir(), "shared-page."
                + UUID.randomUUID().toString() + ".part");
        try {
            if (src.startsWith("https://tush.local/files/")) {
                String rel = src.substring("https://tush.local/files/".length());
                if (!rel.startsWith("chapters/") && !rel.startsWith("imports/")) {
                    throw new Exception("page not found");
                }
                File root = getFilesDir();
                File file = new File(root, rel);
                if (!file.getCanonicalPath().startsWith(
                        root.getCanonicalPath() + File.separator) || !file.isFile()) {
                    throw new Exception("page not found");
                }
                copyFile(file, part);
            } else {
                validateUrl(src, IMAGE_HOSTS);
                downloadWithMirror(src, part);
            }
            if (!isImageFile(part)) throw new Exception("not an image");
            if (shared.exists()) shared.delete();
            if (!part.renameTo(shared)) throw new Exception("network");
            part = null;
            return shared;
        } finally {
            if (part != null && part.exists()) part.delete();
        }
    }

    private String errorJson(Exception e) {
        JSONObject o = new JSONObject();
        try {
            o.put("ok", false);
            o.put("error", errorCode(e));
        } catch (Exception ignored) {}
        return o.toString();
    }

    /** Короткий код ошибки вместо текста Java-исключения: интерфейс
     *  переводит его в человеческую фразу (humanError в app.js).
     *  Проверка TLS при этом не отключается — ReManga с битым
     *  сертификатом честно останется недоступной. */
    private static String errorCode(Exception e) {
        String msg = String.valueOf(e.getMessage());
        String cls = e.getClass().getName();
        if (cls.contains("SSL") || msg.contains("CertPath")
                || msg.contains("Trust anchor")) return "ssl-cert";
        if (cls.contains("UnknownHost")) return "dns";
        if (cls.contains("SocketTimeout")) return "timeout";
        if (msg.startsWith("HTTP ") || msg.equals("host not allowed")
                || msg.equals("cancelled") || msg.equals("bad id")
                || msg.equals("busy") || msg.equals("too-large")
                || msg.equals("too many redirects")
                || msg.equals("bad-apk") || msg.equals("not-newer")
                || msg.equals("no-pages") || msg.equals("not an image")
                || msg.equals("method not allowed")) return msg;
        return "network";
    }

    private void downloadTo(String url, File out) throws Exception {
        HttpURLConnection conn = openWithRedirects(url,
                IMAGE_HOSTS, "GET", null, null, true, 15000, 60000);
        try {
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) throw new Exception("HTTP " + code);
            if (conn.getContentLengthLong() > 40L * 1024 * 1024) {
                throw new Exception("too-large");
            }
            try (InputStream in = conn.getInputStream();
                 FileOutputStream fos = new FileOutputStream(out)) {
                byte[] buf = new byte[32768];
                int n;
                long total = 0;
                while ((n = in.read(buf)) > 0) {
                    fos.write(buf, 0, n);
                    total += n;
                    if (total > 40L * 1024 * 1024) {
                        throw new Exception("too-large");
                    }
                }
            }
        } catch (Exception e) {
            if (out.exists()) out.delete(); // частичный файл не оставляем
            throw e;
        } finally {
            conn.disconnect();
        }
    }

    private JSONObject updateResult(String status) {
        JSONObject o = new JSONObject();
        try { o.put("status", status); } catch (Exception ignored) {}
        return o;
    }

    private void sendUpdateResult(JSONObject result) {
        jsCall("window.onUpdateResult && window.onUpdateResult("
                + JSONObject.quote(result.toString()) + ")");
    }

    /** UI-поток. Без разрешения на установку — в настройки, а скачанный
     *  APK доустановится в onResume после выдачи разрешения. */
    private void installApk(final File apk) {
        if (Build.VERSION.SDK_INT >= 26
                && !getPackageManager().canRequestPackageInstalls()) {
            pendingInstallApk = apk;
            sendUpdateResult(updateResult("install_permission"));
            try {
                Intent settings = new Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getPackageName()));
                startActivity(settings);
            } catch (Exception e) {
                JSONObject o = updateResult("error");
                try { o.put("code", "install-permission"); }
                catch (Exception ignored) {}
                sendUpdateResult(o);
            }
            return;
        }
        if (!installBusy.compareAndSet(false, true)) return;
        sendUpdateResult(updateResult("installing"));
        executor.execute(new Runnable() {
            @Override public void run() {
                PackageInstaller installer = getPackageManager().getPackageInstaller();
                PackageInstaller.Session session = null;
                try {
                    validateApk(apk);
                    PackageInstaller.SessionParams params =
                            new PackageInstaller.SessionParams(
                                    PackageInstaller.SessionParams.MODE_FULL_INSTALL);
                    params.setAppPackageName(getPackageName());
                    int sessionId = installer.createSession(params);
                    session = installer.openSession(sessionId);
                    try (OutputStream out = session.openWrite("tush.apk", 0, apk.length());
                         InputStream in = new FileInputStream(apk)) {
                        byte[] buf = new byte[65536];
                        int n;
                        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                        session.fsync(out);
                    }
                    Intent intent = new Intent(MainActivity.this, InstallReceiver.class);
                    int flags = PendingIntent.FLAG_UPDATE_CURRENT;
                    if (Build.VERSION.SDK_INT >= 31) flags |= PendingIntent.FLAG_MUTABLE;
                    PendingIntent pending = PendingIntent.getBroadcast(
                            MainActivity.this, sessionId, intent, flags);
                    session.commit(pending.getIntentSender());
                } catch (Exception e) {
                    if (session != null) {
                        try { session.abandon(); } catch (Exception ignored) {}
                    }
                    JSONObject o = updateResult("error");
                    try { o.put("code", errorCode(e)); } catch (Exception ignored) {}
                    sendUpdateResult(o);
                } finally {
                    if (session != null) session.close();
                    installBusy.set(false);
                }
            }
        });
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (pendingInstallApk != null
                && (Build.VERSION.SDK_INT < 26
                        || getPackageManager().canRequestPackageInstalls())) {
            File apk = pendingInstallApk;
            pendingInstallApk = null;
            if (apk.isFile()) installApk(apk);
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == 44) {
            if (pendingBackupCallback == null) return;
            final String backupCallbackId = pendingBackupCallback;
            pendingBackupCallback = null;
            if (resultCode != RESULT_OK || data == null || data.getData() == null) {
                jsCallback("__nativeFetch", backupCallbackId,
                        "{\"ok\":false,\"error\":\"cancelled\"}");
                return;
            }
            final Uri backupUri = data.getData();
            executor.execute(new Runnable() {
                @Override public void run() {
                    String payload;
                    try {
                        String text;
                        try (InputStream in =
                                getContentResolver().openInputStream(backupUri)) {
                            if (in == null) throw new Exception("network");
                            ByteArrayOutputStream out = new ByteArrayOutputStream();
                            byte[] buf = new byte[16384];
                            int n;
                            while ((n = in.read(buf)) > 0) {
                                out.write(buf, 0, n);
                                if (out.size() > 8 * 1024 * 1024) {
                                    throw new Exception("too-large");
                                }
                            }
                            text = new String(out.toByteArray(),
                                    StandardCharsets.UTF_8);
                        }
                        JSONObject o = new JSONObject();
                        o.put("ok", true);
                        o.put("text", text);
                        o.put("name", displayName(backupUri));
                        payload = o.toString();
                    } catch (Exception e) {
                        payload = errorJson(e);
                    }
                    jsCallback("__nativeFetch", backupCallbackId, payload);
                }
            });
            return;
        }
        if (requestCode != 43 || pendingImportCallback == null) return;
        final String callbackId = pendingImportCallback;
        pendingImportCallback = null;
        if (resultCode != RESULT_OK || data == null || data.getData() == null) {
            jsCallback("__nativeFetch", callbackId,
                    "{\"ok\":false,\"error\":\"cancelled\"}");
            return;
        }
        final Uri uri = data.getData();
        executor.execute(new Runnable() {
            @Override public void run() {
                String payload;
                try {
                    payload = processImport(uri);
                } catch (Exception e) {
                    payload = errorJson(e);
                }
                jsCallback("__nativeFetch", callbackId, payload);
            }
        });
    }

    private String displayName(Uri uri) {
        String name = "Импорт";
        try (Cursor cursor = getContentResolver().query(uri,
                new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                String n = cursor.getString(0);
                if (n != null && !n.isEmpty()) name = n;
            }
        } catch (Exception ignored) {}
        return name;
    }

    private String processImport(Uri uri) throws Exception {
        String name = displayName(uri);
        String title = name.replaceAll("(?i)\\.(cbz|zip|pdf|jpg|jpeg|png|webp)$", "");
        String id = "imp-" + System.currentTimeMillis() + "-"
                + UUID.randomUUID().toString().substring(0, 8);
        File dir = new File(new File(getFilesDir(), "imports"), id);
        if (!dir.exists()) dir.mkdirs();
        File tmp = new File(getCacheDir(),
                "import-tmp-" + UUID.randomUUID().toString());
        File staging = new File(getCacheDir(),
                "import-staging-" + UUID.randomUUID().toString());
        try {
            try (InputStream in = getContentResolver().openInputStream(uri);
                 FileOutputStream out = new FileOutputStream(tmp)) {
                if (in == null) throw new Exception("network");
                byte[] buf = new byte[32768];
                int n;
                long total = 0;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    total += n;
                    if (total > 1536L * 1024 * 1024) {
                        throw new Exception("too-large");
                    }
                }
            }

            byte[] magic = new byte[4];
            try (InputStream in = new FileInputStream(tmp)) {
                int read = in.read(magic);
                if (read < 4) throw new Exception("empty file");
            }
            boolean isZip = magic[0] == 'P' && magic[1] == 'K';
            boolean isPdf = magic[0] == '%' && magic[1] == 'P'
                    && magic[2] == 'D' && magic[3] == 'F';

            if (isZip) {
                extractZipImages(tmp, dir, staging);
            } else if (isPdf) {
                renderPdf(tmp, dir);
            } else if (isImageName(name) && isImageFile(tmp)) {
                copyFile(tmp, new File(dir, "0001" + imageExt(name)));
            } else {
                throw new Exception("Поддерживаются CBZ, ZIP, PDF и картинки");
            }

            List<File> pages = sortedPages(dir);
            if (pages.isEmpty()) {
                throw new Exception("В файле не нашлось страниц-картинок");
            }
            JSONObject o = new JSONObject();
            o.put("ok", true);
            o.put("id", id);
            o.put("title", title);
            o.put("pages", pageUrls("imports", id, pages));
            o.put("size", dirSize(dir));
            return o.toString();
        } catch (Exception e) {
            deleteRecursively(dir);
            throw e;
        } finally {
            if (tmp.exists()) tmp.delete();
            deleteRecursively(staging);
        }
    }

    private boolean isImageName(String name) {
        String n = name.toLowerCase(Locale.US);
        return n.endsWith(".jpg") || n.endsWith(".jpeg") || n.endsWith(".png")
                || n.endsWith(".webp") || n.endsWith(".gif") || n.endsWith(".avif");
    }

    private void copyFile(File from, File to) throws Exception {
        try (InputStream in = new FileInputStream(from);
             FileOutputStream out = new FileOutputStream(to)) {
            byte[] buf = new byte[32768];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        }
    }

    private void moveFile(File from, File to) throws Exception {
        if (from.renameTo(to)) return;
        copyFile(from, to);
        from.delete();
    }

    /**
     * Распаковка картинок из CBZ/ZIP: лимит записей проверяется до записи,
     * суммарно ≤1.5 ГБ, одна страница ≤40 МБ, magic-проверка каждой.
     * Staging чистит вызывающий (finally в processImport).
     */
    private void extractZipImages(File zip, File dir, File staging)
            throws Exception {
        List<String[]> entries = new ArrayList<>(); // name, temp path
        if (!staging.mkdirs()) throw new Exception("network");
        int index = 0;
        int scanned = 0;
        long extractedTotal = 0;
        try (ZipInputStream zin = new ZipInputStream(new FileInputStream(zip))) {
            ZipEntry entry;
            byte[] buf = new byte[32768];
            while ((entry = zin.getNextEntry()) != null) {
                if (++scanned > 20000) throw new Exception("too-large");
                String name = entry.getName();
                String base = name.substring(name.lastIndexOf('/') + 1);
                if (entry.isDirectory() || base.startsWith(".")
                        || name.contains("__MACOSX") || !isImageName(base)) {
                    continue;
                }
                if (entries.size() >= 2000) throw new Exception("too-large");
                long declared = entry.getSize();
                if (declared > 40L * 1024 * 1024) {
                    throw new Exception("too-large");
                }
                File out = new File(staging, "e" + (index++));
                try (FileOutputStream fos = new FileOutputStream(out)) {
                    int n;
                    long total = 0;
                    while ((n = zin.read(buf)) > 0) {
                        fos.write(buf, 0, n);
                        total += n;
                        if (total > 40L * 1024 * 1024) {
                            throw new Exception("too-large");
                        }
                        if (extractedTotal + total > 1536L * 1024 * 1024) {
                            throw new Exception("too-large");
                        }
                    }
                    extractedTotal += total;
                }
                if (!isImageFile(out)) {
                    out.delete();
                    continue;
                }
                entries.add(new String[]{name, out.getAbsolutePath()});
            }
        }
        Collections.sort(entries, new Comparator<String[]>() {
            @Override public int compare(String[] a, String[] b) {
                return naturalCompare(a[0], b[0]);
            }
        });
        int page = 1;
        for (String[] e : entries) {
            moveFile(new File(e[1]), new File(dir,
                    String.format(Locale.US, "%04d%s", page++, imageExt(e[0]))));
        }
    }

    private void renderPdf(File pdf, File dir) throws Exception {
        ParcelFileDescriptor fd = ParcelFileDescriptor.open(
                pdf, ParcelFileDescriptor.MODE_READ_ONLY);
        PdfRenderer renderer = null;
        try {
            renderer = new PdfRenderer(fd);
            int count = Math.min(renderer.getPageCount(), 2000);
            long totalBytes = 0;
            for (int i = 0; i < count; i++) {
                PdfRenderer.Page page = null;
                Bitmap bmp = null;
                try {
                    page = renderer.openPage(i);
                    int width = 1080;
                    int height = Math.max(1, (int) ((long) width * page.getHeight()
                            / Math.max(1, page.getWidth())));
                    if (height > 4096) {
                        width = Math.max(1, (int) ((long) width * 4096 / height));
                        height = 4096;
                    }
                    bmp = Bitmap.createBitmap(width, height,
                            Bitmap.Config.ARGB_8888);
                    bmp.eraseColor(Color.WHITE);
                    page.render(bmp, null, null,
                            PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY);
                    File out = new File(dir,
                            String.format(Locale.US, "%04d.jpg", i + 1));
                    try (FileOutputStream fos = new FileOutputStream(out)) {
                        if (!bmp.compress(Bitmap.CompressFormat.JPEG, 85, fos)) {
                            throw new Exception("network");
                        }
                    }
                    totalBytes += out.length();
                    if (totalBytes > 1536L * 1024 * 1024) {
                        throw new Exception("too-large");
                    }
                } finally {
                    if (bmp != null) bmp.recycle();
                    if (page != null) page.close();
                }
            }
        } finally {
            if (renderer != null) renderer.close();
            fd.close();
        }
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (readerActive && (keyCode == KeyEvent.KEYCODE_VOLUME_DOWN
                || keyCode == KeyEvent.KEYCODE_VOLUME_UP)) {
            String dir = keyCode == KeyEvent.KEYCODE_VOLUME_DOWN ? "down" : "up";
            if (webView != null) {
                webView.evaluateJavascript(
                        "window.onVolumeKey && window.onVolumeKey('" + dir + "')", null);
            }
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (webView != null) webView.saveState(outState);
        outState.putString("pendingImportCallback", pendingImportCallback);
        outState.putString("pendingBackupCallback", pendingBackupCallback);
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        executor.shutdown();
        super.onDestroy();
    }
}
