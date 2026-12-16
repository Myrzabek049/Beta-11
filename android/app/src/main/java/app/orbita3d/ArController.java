package app.orbita3d;

import android.Manifest;
import android.app.Activity;
import android.content.ContentValues;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Matrix;
import android.net.Uri;
import android.opengl.GLES11Ext;
import android.opengl.GLES20;
import android.opengl.GLSurfaceView;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.view.View;
import android.view.WindowManager;

import com.google.ar.core.ArCoreApk;
import com.google.ar.core.Camera;
import com.google.ar.core.Config;
import com.google.ar.core.Coordinates2d;
import com.google.ar.core.Frame;
import com.google.ar.core.HitResult;
import com.google.ar.core.LightEstimate;
import com.google.ar.core.Plane;
import com.google.ar.core.Point;
import com.google.ar.core.Session;
import com.google.ar.core.Trackable;
import com.google.ar.core.TrackingFailureReason;
import com.google.ar.core.TrackingState;
import com.google.ar.core.exceptions.UnavailableException;

import org.json.JSONObject;

import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;
import java.util.List;

import javax.microedition.khronos.egl.EGLConfig;
import javax.microedition.khronos.opengles.GL10;

/**
 * Собственный AR «Орбиты»: ARCore ведёт камеру и находит поверхности, а модели рисует
 * веб-движок (three.js) в прозрачном WebView поверх изображения камеры.
 * Каждый кадр сюда кладутся матрицы камеры и точка на поверхности в центре экрана —
 * JavaScript забирает их через {@link #stateJson()}.
 */
public class ArController implements GLSurfaceView.Renderer {

    public interface Listener {
        /** Состояние запуска: running, stopped, permission, install, unsupported, error. */
        void onArStatus(String state, String message);
        void onPhotoSaved(boolean ok);
    }

    public static final int REQ_CAMERA = 42;

    private final Activity activity;
    private final GLSurfaceView glView;
    private final Listener listener;

    private Session session;
    private boolean active = false;
    private boolean installRequested = false;
    private int viewW = 1, viewH = 1;
    private boolean geometryDirty = true;

    // Фон с камерой
    private int cameraTex = -1;
    private int program = 0;
    private int aPos, aTex;
    private final FloatBuffer quadPos = floats(new float[]{-1, -1, 1, -1, -1, 1, 1, 1});
    private final FloatBuffer quadTex = floats(new float[8]);
    private final float[] quadPosArr = {-1, -1, 1, -1, -1, 1, 1, 1};
    private final float[] quadTexArr = new float[8];

    // Последнее состояние для JS
    private volatile String state = "{\"tracking\":false}";
    private volatile String pendingOverlay = null;

    public ArController(Activity activity, GLSurfaceView glView, Listener listener) {
        this.activity = activity;
        this.glView = glView;
        this.listener = listener;
        glView.setPreserveEGLContextOnPause(true);
        glView.setEGLContextClientVersion(2);
        glView.setEGLConfigChooser(8, 8, 8, 8, 16, 0);
        glView.setRenderer(this);
        glView.setRenderMode(GLSurfaceView.RENDERMODE_CONTINUOUSLY);
        glView.setVisibility(View.GONE);
    }

    /** Поддерживает ли устройство ARCore (быстрая проверка, без установки). */
    public boolean isSupported() {
        try {
            ArCoreApk.Availability a = ArCoreApk.getInstance().checkAvailability(activity);
            return a.isSupported() || a.isTransient();
        } catch (Exception e) {
            return false;
        }
    }

    public boolean isActive() { return active; }

    /** Запуск AR. Результат приходит в {@link Listener#onArStatus}. */
    public void start() {
        activity.runOnUiThread(() -> {
            if (activity.checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
                listener.onArStatus("permission", "Нужен доступ к камере");
                activity.requestPermissions(new String[]{Manifest.permission.CAMERA}, REQ_CAMERA);
                return;
            }
            try {
                if (session == null) {
                    ArCoreApk.InstallStatus st = ArCoreApk.getInstance().requestInstall(activity, !installRequested);
                    if (st == ArCoreApk.InstallStatus.INSTALL_REQUESTED) {
                        installRequested = true;
                        listener.onArStatus("install", "Установите «Сервисы Google Play для AR» и вернитесь в приложение");
                        return;
                    }
                    session = new Session(activity);
                    Config cfg = new Config(session);
                    cfg.setPlaneFindingMode(Config.PlaneFindingMode.HORIZONTAL_AND_VERTICAL);
                    cfg.setLightEstimationMode(Config.LightEstimationMode.AMBIENT_INTENSITY);
                    cfg.setUpdateMode(Config.UpdateMode.LATEST_CAMERA_IMAGE);
                    cfg.setFocusMode(Config.FocusMode.AUTO);
                    if (session.isDepthModeSupported(Config.DepthMode.AUTOMATIC)) cfg.setDepthMode(Config.DepthMode.AUTOMATIC);
                    session.configure(cfg);
                }
                session.resume();
                active = true;
                geometryDirty = true;
                glView.setVisibility(View.VISIBLE);
                glView.onResume();
                activity.getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                listener.onArStatus("running", "");
            } catch (UnavailableException e) {
                installRequested = false;
                listener.onArStatus("unsupported", "Это устройство не поддерживает ARCore: " + e.getClass().getSimpleName());
            } catch (Exception e) {
                installRequested = false;
                listener.onArStatus("error", "Не удалось запустить AR: " + e.getMessage());
            }
        });
    }

    public void stop() {
        activity.runOnUiThread(() -> {
            active = false;
            if (session != null) session.pause();
            glView.onPause();
            glView.setVisibility(View.GONE);
            activity.getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            state = "{\"tracking\":false}";
            listener.onArStatus("stopped", "");
        });
    }

    /** Вызывать из onResume активности: продолжает AR, если он был включён. */
    public void onResume() {
        if (installRequested && session == null) { start(); return; }
        if (active && session != null) {
            try {
                session.resume();
                glView.onResume();
            } catch (Exception e) {
                listener.onArStatus("error", "Камера недоступна: " + e.getMessage());
            }
        }
    }

    public void onPause() {
        if (session != null && active) {
            glView.onPause();
            session.pause();
        }
    }

    public void onDestroy() {
        if (session != null) { session.close(); session = null; }
    }

    public void onCameraPermission(boolean granted) {
        if (granted) start();
        else listener.onArStatus("error", "Без доступа к камере AR не работает. Разрешите его в настройках телефона.");
    }

    public String stateJson() { return state; }

    /** Сохраняет AR-фото: кадр камеры + слой с моделями (PNG в base64 от WebView). */
    public void requestPhoto(String overlayBase64) { pendingOverlay = overlayBase64; }

    // ---------- GLSurfaceView.Renderer ----------

    @Override
    public void onSurfaceCreated(GL10 gl, EGLConfig config) {
        GLES20.glClearColor(0f, 0f, 0f, 1f);
        int[] t = new int[1];
        GLES20.glGenTextures(1, t, 0);
        cameraTex = t[0];
        GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, cameraTex);
        GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_WRAP_S, GLES20.GL_CLAMP_TO_EDGE);
        GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_WRAP_T, GLES20.GL_CLAMP_TO_EDGE);
        GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_LINEAR);
        GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_LINEAR);
        program = buildProgram(
                "attribute vec4 a_Position; attribute vec2 a_TexCoord; varying vec2 v_TexCoord;" +
                "void main() { gl_Position = a_Position; v_TexCoord = a_TexCoord; }",
                "#extension GL_OES_EGL_image_external : require\n" +
                "precision mediump float; uniform samplerExternalOES sTexture; varying vec2 v_TexCoord;" +
                "void main() { gl_FragColor = texture2D(sTexture, v_TexCoord); }");
        aPos = GLES20.glGetAttribLocation(program, "a_Position");
        aTex = GLES20.glGetAttribLocation(program, "a_TexCoord");
        geometryDirty = true;
    }

    @Override
    public void onSurfaceChanged(GL10 gl, int width, int height) {
        viewW = width;
        viewH = height;
        GLES20.glViewport(0, 0, width, height);
        geometryDirty = true;
    }

    @Override
    public void onDrawFrame(GL10 gl) {
        GLES20.glClear(GLES20.GL_COLOR_BUFFER_BIT | GLES20.GL_DEPTH_BUFFER_BIT);
        Session s = session;
        if (s == null || !active) return;
        try {
            if (geometryDirty) {
                s.setDisplayGeometry(displayRotation(), viewW, viewH);
                geometryDirty = false;
            }
            s.setCameraTextureName(cameraTex);
            Frame frame = s.update();
            Camera camera = frame.getCamera();

            if (frame.hasDisplayGeometryChanged() || quadTexArr[0] == 0 && quadTexArr[1] == 0 && quadTexArr[2] == 0) {
                frame.transformCoordinates2d(Coordinates2d.OPENGL_NORMALIZED_DEVICE_COORDINATES, quadPosArr,
                        Coordinates2d.TEXTURE_NORMALIZED, quadTexArr);
                quadTex.position(0);
                quadTex.put(quadTexArr);
                quadTex.position(0);
            }
            if (frame.getTimestamp() != 0) drawBackground();

            String overlay = pendingOverlay;
            if (overlay != null) {
                pendingOverlay = null;
                savePhoto(overlay);
            }

            JSONObject o = new JSONObject();
            boolean tracking = camera.getTrackingState() == TrackingState.TRACKING;
            o.put("tracking", tracking);
            if (!tracking) {
                o.put("reason", reason(camera.getTrackingFailureReason()));
                state = o.toString();
                return;
            }
            float[] view = new float[16];
            float[] proj = new float[16];
            camera.getViewMatrix(view, 0);
            camera.getProjectionMatrix(proj, 0, 0.01f, 200f);
            o.put("view", arr(view));
            o.put("proj", arr(proj));

            // Поверхность в центре экрана — туда смотрит прицел.
            float[] hitM = null;
            String surface = null;
            List<HitResult> hits = frame.hitTest(viewW / 2f, viewH / 2f);
            for (HitResult h : hits) {
                Trackable t = h.getTrackable();
                if (t.getTrackingState() != TrackingState.TRACKING) continue;
                if (t instanceof Plane && ((Plane) t).isPoseInPolygon(h.getHitPose())) {
                    hitM = new float[16];
                    h.getHitPose().toMatrix(hitM, 0);
                    surface = ((Plane) t).getType() == Plane.Type.VERTICAL ? "wall" : "floor";
                    break;
                }
                if (t instanceof Point && ((Point) t).getOrientationMode() == Point.OrientationMode.ESTIMATED_SURFACE_NORMAL) {
                    hitM = new float[16];
                    h.getHitPose().toMatrix(hitM, 0);
                    surface = "point";
                    break;
                }
            }
            if (hitM != null) {
                o.put("hit", arr(hitM));
                o.put("surface", surface);
            }
            boolean anyPlane = false;
            for (Plane p : s.getAllTrackables(Plane.class)) {
                if (p.getTrackingState() == TrackingState.TRACKING && p.getSubsumedBy() == null) { anyPlane = true; break; }
            }
            o.put("planes", anyPlane);
            LightEstimate le = frame.getLightEstimate();
            if (le.getState() == LightEstimate.State.VALID) o.put("light", le.getPixelIntensity());
            state = o.toString();
        } catch (Throwable e) {
            state = "{\"tracking\":false,\"reason\":\"Ошибка AR\"}";
        }
    }

    private void drawBackground() {
        GLES20.glDisable(GLES20.GL_DEPTH_TEST);
        GLES20.glDepthMask(false);
        GLES20.glUseProgram(program);
        GLES20.glActiveTexture(GLES20.GL_TEXTURE0);
        GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, cameraTex);
        quadPos.position(0);
        GLES20.glVertexAttribPointer(aPos, 2, GLES20.GL_FLOAT, false, 0, quadPos);
        GLES20.glVertexAttribPointer(aTex, 2, GLES20.GL_FLOAT, false, 0, quadTex);
        GLES20.glEnableVertexAttribArray(aPos);
        GLES20.glEnableVertexAttribArray(aTex);
        GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4);
        GLES20.glDisableVertexAttribArray(aPos);
        GLES20.glDisableVertexAttribArray(aTex);
        GLES20.glDepthMask(true);
        GLES20.glEnable(GLES20.GL_DEPTH_TEST);
    }

    /** Читает кадр камеры с GPU и накладывает поверх слой с моделями. Выполняется на GL-потоке. */
    private void savePhoto(String overlayBase64) {
        int w = viewW, h = viewH;
        ByteBuffer buf = ByteBuffer.allocateDirect(w * h * 4).order(ByteOrder.nativeOrder());
        GLES20.glReadPixels(0, 0, w, h, GLES20.GL_RGBA, GLES20.GL_UNSIGNED_BYTE, buf);
        new Thread(() -> {
            boolean ok = false;
            try {
                Bitmap raw = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
                buf.rewind();
                raw.copyPixelsFromBuffer(buf);
                Matrix flip = new Matrix();
                flip.preScale(1, -1);
                Bitmap photo = Bitmap.createBitmap(raw, 0, 0, w, h, flip, false).copy(Bitmap.Config.ARGB_8888, true);
                raw.recycle();
                byte[] png = Base64.decode(overlayBase64, Base64.DEFAULT);
                Bitmap overlay = BitmapFactory.decodeByteArray(png, 0, png.length);
                if (overlay != null) {
                    Canvas c = new Canvas(photo);
                    c.drawBitmap(Bitmap.createScaledBitmap(overlay, w, h, true), 0, 0, null);
                }
                String name = "Orbita3D_AR_" + System.currentTimeMillis() + ".jpg";
                if (Build.VERSION.SDK_INT >= 29) {
                    ContentValues v = new ContentValues();
                    v.put(MediaStore.Images.Media.DISPLAY_NAME, name);
                    v.put(MediaStore.Images.Media.MIME_TYPE, "image/jpeg");
                    v.put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/Орбита 3D");
                    Uri uri = activity.getContentResolver().insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, v);
                    if (uri != null) {
                        try (OutputStream os = activity.getContentResolver().openOutputStream(uri)) {
                            if (os != null) ok = photo.compress(Bitmap.CompressFormat.JPEG, 92, os);
                        }
                    }
                } else {
                    java.io.File dir = activity.getExternalFilesDir(Environment.DIRECTORY_PICTURES);
                    if (dir != null) {
                        dir.mkdirs();
                        try (OutputStream os = new java.io.FileOutputStream(new java.io.File(dir, name))) {
                            ok = photo.compress(Bitmap.CompressFormat.JPEG, 92, os);
                        }
                    }
                }
            } catch (Throwable ignored) {
                ok = false;
            }
            final boolean result = ok;
            activity.runOnUiThread(() -> listener.onPhotoSaved(result));
        }).start();
    }

    private int displayRotation() {
        int r = Build.VERSION.SDK_INT >= 30 && activity.getDisplay() != null
                ? activity.getDisplay().getRotation()
                : activity.getWindowManager().getDefaultDisplay().getRotation();
        return r;
    }

    private static String reason(TrackingFailureReason r) {
        switch (r) {
            case BAD_STATE: return "AR перезапускается…";
            case INSUFFICIENT_LIGHT: return "Слишком темно — добавьте света";
            case EXCESSIVE_MOTION: return "Двигайте телефон медленнее";
            case INSUFFICIENT_FEATURES: return "Наведите камеру на поверхность с узором или предметами";
            case CAMERA_UNAVAILABLE: return "Камера занята другим приложением";
            default: return "Медленно поводите телефоном по сторонам";
        }
    }

    private static org.json.JSONArray arr(float[] m) throws org.json.JSONException {
        org.json.JSONArray a = new org.json.JSONArray();
        for (float f : m) a.put((double) f);
        return a;
    }

    private static FloatBuffer floats(float[] a) {
        FloatBuffer b = ByteBuffer.allocateDirect(a.length * 4).order(ByteOrder.nativeOrder()).asFloatBuffer();
        b.put(a);
        b.position(0);
        return b;
    }

    private static int buildProgram(String vs, String fs) {
        int v = compile(GLES20.GL_VERTEX_SHADER, vs);
        int f = compile(GLES20.GL_FRAGMENT_SHADER, fs);
        int p = GLES20.glCreateProgram();
        GLES20.glAttachShader(p, v);
        GLES20.glAttachShader(p, f);
        GLES20.glLinkProgram(p);
        return p;
    }

    private static int compile(int type, String src) {
        int s = GLES20.glCreateShader(type);
        GLES20.glShaderSource(s, src);
        GLES20.glCompileShader(s);
        return s;
    }
}
