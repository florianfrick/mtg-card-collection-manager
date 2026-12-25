package com.florianfrick.mtgmanager;

import android.Manifest;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Rect;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.Text;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.latin.TextRecognizerOptions;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.List;

/**
 * The native half of the Android app: on-device OCR (ML Kit, bundled model, no
 * network) and file downloads, exposed to the WebView as Capacitor.Plugins.MtgNative.
 * Called from mobile/api.js (word boxes for card detection) and
 * mobile/native-boot.js (camera permission + saving sell-plan exports).
 */
@CapacitorPlugin(
    name = "MtgNative",
    permissions = {
        @Permission(alias = "camera", strings = { Manifest.permission.CAMERA })
    }
)
public class MtgNativePlugin extends Plugin {

    private TextRecognizer recognizer;

    private TextRecognizer recognizer() {
        if (recognizer == null) {
            recognizer = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS);
        }
        return recognizer;
    }

    @Override
    protected void handleOnDestroy() {
        if (recognizer != null) {
            recognizer.close();
            recognizer = null;
        }
        super.handleOnDestroy();
    }

    /** Decode a data URL / raw base64 string into bytes. */
    private static byte[] decodeImage(String image) {
        int comma = image.indexOf(',');
        String b64 = comma >= 0 ? image.substring(comma + 1) : image;
        return Base64.decode(b64, Base64.DEFAULT);
    }

    /**
     * Recognize text in an image. Resolves { width, height, ms, words: [{ text,
     * conf, x0, y0, x1, y1 }] } in bitmap pixels — the shape src/matcher.js and
     * src/identify.js expect.
     */
    @PluginMethod
    public void recognizeText(PluginCall call) {
        String image = call.getString("image");
        if (image == null || image.isEmpty()) {
            call.reject("image is required");
            return;
        }
        final long started = System.currentTimeMillis();
        final Bitmap bitmap;
        try {
            byte[] bytes = decodeImage(image);
            bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
        } catch (Exception e) {
            call.reject("could not decode the image: " + e.getMessage());
            return;
        }
        if (bitmap == null) {
            call.reject("could not decode the image");
            return;
        }

        InputImage input = InputImage.fromBitmap(bitmap, 0);
        recognizer().process(input).addOnSuccessListener(text -> {
            try {
                JSArray words = new JSArray();
                for (Text.TextBlock block : text.getTextBlocks()) {
                    for (Text.Line line : block.getLines()) {
                        for (Text.Element el : line.getElements()) {
                            String t = el.getText();
                            if (t == null || t.trim().isEmpty()) continue;
                            Rect r = el.getBoundingBox();
                            if (r == null) continue;
                            Float confidence = el.getConfidence();
                            double conf = confidence == null ? 100.0 : Math.round(confidence * 1000.0) / 10.0;
                            JSObject w = new JSObject();
                            w.put("text", t);
                            w.put("conf", conf);
                            w.put("x0", r.left);
                            w.put("y0", r.top);
                            w.put("x1", r.right);
                            w.put("y1", r.bottom);
                            words.put(w);
                        }
                    }
                }
                JSObject res = new JSObject();
                res.put("width", bitmap.getWidth());
                res.put("height", bitmap.getHeight());
                res.put("ms", System.currentTimeMillis() - started);
                res.put("words", words);
                call.resolve(res);
            } catch (Exception e) {
                call.reject("could not read OCR result: " + e.getMessage());
            } finally {
                bitmap.recycle();
            }
        }).addOnFailureListener(e -> {
            bitmap.recycle();
            call.reject("OCR failed: " + e.getMessage());
        });
    }

    /** Ask for the Android camera runtime permission (used before getUserMedia). */
    @PluginMethod
    public void ensureCameraPermission(PluginCall call) {
        if (getPermissionState("camera") == PermissionState.GRANTED) {
            JSObject res = new JSObject();
            res.put("granted", true);
            call.resolve(res);
            return;
        }
        requestPermissionForAlias("camera", call, "cameraPermissionCallback");
    }

    @PermissionCallback
    private void cameraPermissionCallback(PluginCall call) {
        JSObject res = new JSObject();
        res.put("granted", getPermissionState("camera") == PermissionState.GRANTED);
        call.resolve(res);
    }

    /**
     * Save a text export into the phone's Downloads folder under
     * "MTG Collection Manager". On Android 10+ this goes through MediaStore (no
     * storage permission needed); older versions use the app's external files
     * directory.
     */
    @PluginMethod
    public void saveDownload(PluginCall call) {
        String name = call.getString("name", "mtg-export.txt");
        String mime = call.getString("mime", "text/plain");
        String text = call.getString("text", "");
        name = name.replaceAll("[\\\\/:*?\"<>|]", "_");
        byte[] data = text.getBytes(StandardCharsets.UTF_8);

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ContentResolver cr = getContext().getContentResolver();
                ContentValues values = new ContentValues();
                values.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
                values.put(MediaStore.MediaColumns.MIME_TYPE, mime);
                values.put(MediaStore.MediaColumns.RELATIVE_PATH,
                    Environment.DIRECTORY_DOWNLOADS + "/MTG Collection Manager");
                values.put(MediaStore.MediaColumns.IS_PENDING, 1);
                Uri uri = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (uri == null) throw new IOException("could not create the download entry");
                try (OutputStream os = cr.openOutputStream(uri)) {
                    if (os == null) throw new IOException("could not open the download for writing");
                    os.write(data);
                    os.flush();
                }
                ContentValues done = new ContentValues();
                done.put(MediaStore.MediaColumns.IS_PENDING, 0);
                cr.update(uri, done, null, null);

                JSObject res = new JSObject();
                res.put("path", "Downloads/MTG Collection Manager/" + name);
                call.resolve(res);
            } else {
                File dir = getContext().getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                if (dir == null) dir = getContext().getFilesDir();
                if (!dir.exists() && !dir.mkdirs()) throw new IOException("could not create " + dir);
                File out = new File(dir, name);
                try (FileOutputStream fos = new FileOutputStream(out)) {
                    fos.write(data);
                }
                JSObject res = new JSObject();
                res.put("path", out.getAbsolutePath());
                call.resolve(res);
            }
        } catch (Exception e) {
            call.reject("could not save the file: " + e.getMessage());
        }
    }
}
