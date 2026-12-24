package app.orbita3d;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Color;
import android.net.Uri;
import android.opengl.GLSurfaceView;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;

import androidx.core.content.FileProvider;
import androidx.webkit.WebViewAssetLoader;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URLConnection;
import java.util.ArrayList;
import java.util.List;

/**
 * Оболочка «Орбиты 3D»: веб-приложение из assets/www в WebView
 * и мост к системе (файлы, «Поделиться», сохранение, AR через Scene Viewer).
 */
public class MainActivity extends Activity {

    private static final String HOST = "appassets.androidplatform.net";
    private static final String START_URL = "https://" + HOST + "/assets/www/index.html";
    private static final int REQ_FILES = 1;
    private static final String CX = "com.cxinventor.file.explorer";

    private WebView web;
    private ValueCallback<Uri[]> fileCallback;
    private final List<File> incoming = new ArrayList<>();
    private boolean pageReady = false;
    private ArController ar;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        web = new WebView(this);
        // Android 15 рисует приложение под системными панелями — отступаем от строки состояния,
        // выреза камеры и полоски жестов, чтобы интерфейс не залезал под них.
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(0xFF0E1116);
        // Слой камеры для собственного AR лежит под WebView и включается только во время AR.
        GLSurfaceView arView = new GLSurfaceView(this);
        root.addView(arView, new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        ar = new ArController(this, arView, new ArController.Listener() {
            @Override
            public void onArStatus(String state, String message) {
                if ("running".equals(state)) {
                    web.setBackgroundColor(Color.TRANSPARENT);
                } else if (!"permission".equals(state)) {
                    web.setBackgroundColor(0xFF0E1116);
                }
                callJs("window.orbitaARStatus && window.orbitaARStatus(" + JSONObject.quote(state) + "," + JSONObject.quote(message) + ")");
            }

            @Override
            public void onPhotoSaved(boolean ok) {
                callJs("window.orbitaARPhoto && window.orbitaARPhoto(" + ok + ")");
            }
        });
        root.addView(web, new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        ViewCompat.setOnApplyWindowInsetsListener(root, (v, insets) -> {
            Insets b = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout() | WindowInsetsCompat.Type.ime());
            v.setPadding(b.left, b.top, b.right, b.bottom);
            return WindowInsetsCompat.CONSUMED;
        });
        setContentView(root);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(true);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);

        final File incomingDir = new File(getCacheDir(), "incoming");
        final WebViewAssetLoader loader = new WebViewAssetLoader.Builder()
                .setDomain(HOST)
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .addPathHandler("/incoming/", path -> {
                    File f = new File(incomingDir, path);
                    try {
                        if (!f.getCanonicalPath().startsWith(incomingDir.getCanonicalPath())) return null;
                        return new WebResourceResponse(guessMime(f.getName()), null, new FileInputStream(f));
                    } catch (IOException e) {
                        return null;
                    }
                })
                .build();

        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                WebResourceResponse r = loader.shouldInterceptRequest(request.getUrl());
                if (r != null && request.getUrl().getPath() != null && request.getUrl().getPath().endsWith(".js")) {
                    r.setMimeType("text/javascript");
                }
                return r;
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri u = request.getUrl();
                if (HOST.equals(u.getHost())) return false;
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (ActivityNotFoundException ignored) { }
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                pageReady = true;
                deliverIncoming();
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                String[] types = params.getAcceptTypes();
                String type = types != null && types.length == 1 && types[0] != null && !types[0].isEmpty() ? types[0] : "*/*";
                if (type.startsWith(".")) type = "*/*";
                boolean multi = params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE;
                String mode = pickerMode();
                Intent get = new Intent(Intent.ACTION_GET_CONTENT);
                if (type.contains(",")) {
                    get.setType("*/*");
                    get.putExtra(Intent.EXTRA_MIME_TYPES, type.split("\\s*,\\s*"));
                } else get.setType(type);
                get.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multi);
                Intent launch;
                if ("cx".equals(mode) && cxInstalled()) {
                    // Сразу CX Проводник.
                    launch = new Intent(get).setPackage(CX);
                    if (launch.resolveActivity(getPackageManager()) == null) launch = Intent.createChooser(get, "Чем выбрать файл");
                } else if ("system".equals(mode)) {
                    launch = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                    launch.addCategory(Intent.CATEGORY_OPENABLE);
                    launch.setType(get.getType());
                    if (get.hasExtra(Intent.EXTRA_MIME_TYPES)) launch.putExtra(Intent.EXTRA_MIME_TYPES, get.getStringArrayExtra(Intent.EXTRA_MIME_TYPES));
                    launch.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multi);
                } else {
                    // Список всех приложений, которые умеют выбирать файлы (CX Проводник, «Файлы», галерея…).
                    launch = Intent.createChooser(get, "Чем выбрать файл");
                }
                try {
                    startActivityForResult(launch, REQ_FILES);
                } catch (ActivityNotFoundException e) {
                    try {
                        Intent d = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                        d.addCategory(Intent.CATEGORY_OPENABLE);
                        d.setType("*/*");
                        d.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multi);
                        startActivityForResult(d, REQ_FILES);
                    } catch (ActivityNotFoundException e2) {
                        fileCallback = null;
                        return false;
                    }
                }
                return true;
            }
        });

        web.addJavascriptInterface(new Bridge(), "OrbitaAndroid");
        handleIntent(getIntent());
        web.loadUrl(START_URL);
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (ar != null) ar.onResume();
    }

    @Override
    protected void onPause() {
        if (ar != null) ar.onPause();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        if (ar != null) ar.onDestroy();
        super.onDestroy();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == ArController.REQ_CAMERA && ar != null) {
            ar.onCameraPermission(grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED);
        }
    }

    private boolean cxInstalled() {
        try { getPackageManager().getPackageInfo(CX, 0); return true; } catch (PackageManager.NameNotFoundException e) { return false; }
    }

    /** cx — сразу CX Проводник, ask — список приложений, system — встроенный выбор файлов. */
    private String pickerMode() {
        String m = getSharedPreferences("orbita", MODE_PRIVATE).getString("picker2", null);
        if (m == null) m = cxInstalled() ? "cx" : "ask";
        return m;
    }

    private void callJs(String code) {
        runOnUiThread(() -> { if (web != null) web.evaluateJavascript(code, null); });
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        handleIntent(intent);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQ_FILES || fileCallback == null) return;
        Uri[] result = null;
        if (resultCode == RESULT_OK && data != null) {
            ClipData clip = data.getClipData();
            if (clip != null) {
                result = new Uri[clip.getItemCount()];
                for (int i = 0; i < clip.getItemCount(); i++) result[i] = clip.getItemAt(i).getUri();
            } else if (data.getData() != null) {
                result = new Uri[]{data.getData()};
            }
        }
        fileCallback.onReceiveValue(result);
        fileCallback = null;
    }

    @Override
    public void onBackPressed() {
        web.evaluateJavascript("window.orbitaBack ? window.orbitaBack() : false", value -> {
            if (!"true".equals(value)) MainActivity.super.onBackPressed();
        });
    }

    // ---------- Файлы из «Открыть с помощью» и «Поделиться» ----------

    private void handleIntent(Intent intent) {
        if (intent == null) return;
        List<Uri> uris = new ArrayList<>();
        String action = intent.getAction();
        if ((Intent.ACTION_VIEW.equals(action) || Intent.ACTION_EDIT.equals(action)) && intent.getData() != null) {
            uris.add(intent.getData());
        } else if (Intent.ACTION_SEND.equals(action)) {
            Uri u = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (u != null) uris.add(u);
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) uris.addAll(list);
        }
        if (uris.isEmpty()) return;
        new Thread(() -> {
            File dir = new File(getCacheDir(), "incoming");
            dir.mkdirs();
            List<File> copied = new ArrayList<>();
            for (Uri u : uris) {
                try {
                    String name = safeName(displayName(u));
                    File out = new File(dir, System.currentTimeMillis() + "_" + name);
                    try (InputStream in = getContentResolver().openInputStream(u);
                         OutputStream os = new FileOutputStream(out)) {
                        if (in == null) continue;
                        copy(in, os);
                    }
                    copied.add(out);
                } catch (Exception e) {
                    runOnUiThread(() -> toast("Не удалось прочитать файл"));
                }
            }
            runOnUiThread(() -> {
                synchronized (incoming) { incoming.addAll(copied); }
                deliverIncoming();
            });
        }).start();
        intent.setAction(null);
    }

    private void deliverIncoming() {
        boolean has;
        synchronized (incoming) { has = !incoming.isEmpty(); }
        if (pageReady && has) web.evaluateJavascript("window.orbitaIncoming && window.orbitaIncoming()", null);
    }

    private String displayName(Uri u) {
        String name = null;
        if (ContentResolver.SCHEME_CONTENT.equals(u.getScheme())) {
            try (Cursor c = getContentResolver().query(u, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
                if (c != null && c.moveToFirst()) name = c.getString(0);
            } catch (Exception ignored) { }
        }
        if (name == null) name = u.getLastPathSegment();
        return name == null ? "file" : name;
    }

    private static String safeName(String n) {
        n = n.replaceAll("[\\\\/:*?\"<>|]", "_");
        int slash = n.lastIndexOf('/');
        return slash >= 0 ? n.substring(slash + 1) : n;
    }

    private static void copy(InputStream in, OutputStream out) throws IOException {
        byte[] buf = new byte[1 << 16];
        int r;
        while ((r = in.read(buf)) > 0) out.write(buf, 0, r);
    }

    private static String guessMime(String name) {
        String lower = name.toLowerCase();
        if (lower.endsWith(".glb")) return "model/gltf-binary";
        if (lower.endsWith(".gltf")) return "model/gltf+json";
        String m = URLConnection.guessContentTypeFromName(name);
        return m != null ? m : "application/octet-stream";
    }

    private void toast(String msg) {
        Toast.makeText(this, msg, Toast.LENGTH_LONG).show();
    }

    private File writeCache(String sub, String name, byte[] data) throws IOException {
        File dir = new File(getCacheDir(), sub);
        dir.mkdirs();
        File f = new File(dir, safeName(name));
        try (OutputStream os = new FileOutputStream(f)) { os.write(data); }
        return f;
    }

    // ---------- Мост для JavaScript ----------

    private class Bridge {

        /** Список полученных файлов: [{name, url}]. Файлы отдаются по адресу /incoming/… */
        @JavascriptInterface
        public String takeIncoming() {
            JSONArray arr = new JSONArray();
            synchronized (incoming) {
                for (File f : incoming) {
                    try {
                        JSONObject o = new JSONObject();
                        String n = f.getName();
                        o.put("name", n.substring(n.indexOf('_') + 1));
                        o.put("url", "https://" + HOST + "/incoming/" + Uri.encode(n));
                        arr.put(o);
                    } catch (Exception ignored) { }
                }
                incoming.clear();
            }
            return arr.toString();
        }

        /** Сохраняет файл в «Загрузки/Орбита 3D». Возвращает true при успехе. */
        @JavascriptInterface
        public boolean saveFile(String name, String mime, String base64) {
            try {
                byte[] data = Base64.decode(base64, Base64.DEFAULT);
                name = safeName(name);
                if (Build.VERSION.SDK_INT >= 29) {
                    ContentValues v = new ContentValues();
                    v.put(MediaStore.Downloads.DISPLAY_NAME, name);
                    v.put(MediaStore.Downloads.MIME_TYPE, mime);
                    v.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Орбита 3D");
                    Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
                    if (uri == null) throw new IOException("insert failed");
                    try (OutputStream os = getContentResolver().openOutputStream(uri)) {
                        if (os == null) throw new IOException("no stream");
                        os.write(data);
                    }
                } else {
                    File dir = new File(getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "");
                    dir.mkdirs();
                    try (OutputStream os = new FileOutputStream(new File(dir, name))) { os.write(data); }
                }
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        /** Системное меню «Поделиться». */
        @JavascriptInterface
        public boolean shareFile(String name, String mime, String base64) {
            try {
                File f = writeCache("share", name, Base64.decode(base64, Base64.DEFAULT));
                Uri uri = FileProvider.getUriForFile(MainActivity.this, getPackageName() + ".files", f);
                Intent i = new Intent(Intent.ACTION_SEND);
                i.setType(mime);
                i.putExtra(Intent.EXTRA_STREAM, uri);
                i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                runOnUiThread(() -> startActivity(Intent.createChooser(i, "Поделиться")));
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        /** Есть ли на телефоне сервисы Google Play для AR. */
        @JavascriptInterface
        public boolean hasARCore() {
            try {
                getPackageManager().getPackageInfo("com.google.ar.core", 0);
                return true;
            } catch (PackageManager.NameNotFoundException e) {
                return false;
            }
        }

        /** Открывает GLB-модель в Google Scene Viewer (AR). */
        @JavascriptInterface
        public String openAR(String name, String base64, boolean resizable) {
            try {
                File f = writeCache("ar", "model.glb", Base64.decode(base64, Base64.DEFAULT));
                Uri content = FileProvider.getUriForFile(MainActivity.this, getPackageName() + ".files", f);
                Uri data = Uri.parse("https://arvr.google.com/scene-viewer/1.2").buildUpon()
                        .appendQueryParameter("file", content.toString())
                        .appendQueryParameter("mode", "ar_preferred")
                        .appendQueryParameter("title", name)
                        .appendQueryParameter("resizable", resizable ? "true" : "false")
                        .build();
                Intent i = new Intent(Intent.ACTION_VIEW);
                i.setDataAndType(data, "model/gltf-binary");
                i.setClipData(ClipData.newRawUri("model", content));
                i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                i.putExtra("browser_fallback_url", "https://developers.google.com/ar");
                for (String pkg : new String[]{"com.google.ar.core", "com.google.android.googlequicksearchbox"}) {
                    grantUriPermission(pkg, content, Intent.FLAG_GRANT_READ_URI_PERMISSION);
                }
                PackageManager pm = getPackageManager();
                i.setPackage("com.google.ar.core");
                if (i.resolveActivity(pm) == null) i.setPackage("com.google.android.googlequicksearchbox");
                if (i.resolveActivity(pm) == null) return "no-viewer";
                runOnUiThread(() -> {
                    try { startActivity(i); } catch (Exception e) { toast("Не удалось открыть AR"); }
                });
                return "ok";
            } catch (Exception e) {
                return "error: " + e.getMessage();
            }
        }

        /** Собственный AR внутри приложения (ARCore). */
        @JavascriptInterface
        public boolean arSupported() { return ar != null && ar.isSupported(); }

        @JavascriptInterface
        public void arStart() { ar.start(); }

        @JavascriptInterface
        public void arStop() { ar.stop(); }

        /** Матрицы камеры и точка на поверхности для текущего кадра (JSON). */
        @JavascriptInterface
        public String arState() { return ar.stateJson(); }

        /** AR-фото: overlay — PNG-слой с моделями из WebView (base64). */
        @JavascriptInterface
        public void arPhoto(String overlayBase64) { ar.requestPhoto(overlayBase64); }

        /** Как выбирать файлы: "ask" — список приложений (CX Проводник и др.), "system" — встроенный выбор. */
        @JavascriptInterface
        public String getPicker() { return pickerMode(); }

        @JavascriptInterface
        public void setPicker(String mode) {
            String m = "system".equals(mode) || "cx".equals(mode) ? mode : "ask";
            getSharedPreferences("orbita", MODE_PRIVATE).edit().putString("picker2", m).apply();
        }

        @JavascriptInterface
        public boolean hasCX() { return cxInstalled(); }

        /** Открыть папку «Загрузки/Орбита 3D» в файловом менеджере (CX Проводник и др.). */
        @JavascriptInterface
        public boolean openSavedFolder() {
            try {
                Uri dir = Uri.parse("content://com.android.externalstorage.documents/document/primary%3ADownload%2F%D0%9E%D1%80%D0%B1%D0%B8%D1%82%D0%B0%203D");
                Intent i = new Intent(Intent.ACTION_VIEW);
                i.setDataAndType(dir, "vnd.android.document/directory");
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                Intent chooser = Intent.createChooser(i, "Открыть папку «Орбита 3D»");
                runOnUiThread(() -> {
                    try { startActivity(chooser); } catch (Exception e) { toast("Папка: Загрузки / Орбита 3D"); }
                });
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        @JavascriptInterface
        public String version() {
            try {
                return getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
            } catch (Exception e) {
                return "";
            }
        }
    }
}
