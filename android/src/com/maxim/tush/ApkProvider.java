package com.maxim.tush;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.File;
import java.io.FileNotFoundException;

/**
 * Отдаёт скачанный APK установщику Android (замена FileProvider без
 * androidx) и картинку страницы для шаринга. Точный whitelist имён:
 * tush-update.apk, shared-page.jpg/png/webp — всё остальное 404.
 */
public class ApkProvider extends ContentProvider {
    private File fileFor(Uri uri) {
        String segment = uri.getLastPathSegment();
        if (segment == null) return null;
        if (segment.equals("tush-update.apk")) {
            File external = getContext().getExternalFilesDir(null);
            if (external == null) return null;
            return new File(new File(external, "updates"), "tush-update.apk");
        }
        if (segment.equals("shared-page.jpg")
                || segment.equals("shared-page.png")
                || segment.equals("shared-page.webp")) {
            return new File(getContext().getCacheDir(), segment);
        }
        return null;
    }

    @Override
    public boolean onCreate() { return true; }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode)
            throws FileNotFoundException {
        File file = fileFor(uri);
        if (file == null || !file.isFile()) {
            throw new FileNotFoundException(uri.toString());
        }
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection,
                        String[] selectionArgs, String sortOrder) {
        MatrixCursor cursor = new MatrixCursor(
                new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE});
        File file = fileFor(uri);
        if (file != null) {
            cursor.addRow(new Object[]{file.getName(), file.length()});
        }
        return cursor;
    }

    @Override
    public String getType(Uri uri) {
        String segment = uri.getLastPathSegment();
        if (segment == null) return null;
        if (segment.equals("shared-page.jpg")) return "image/jpeg";
        if (segment.equals("shared-page.png")) return "image/png";
        if (segment.equals("shared-page.webp")) return "image/webp";
        if (segment.equals("tush-update.apk")) {
            return "application/vnd.android.package-archive";
        }
        return null;
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) { return null; }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) { return 0; }

    @Override
    public int update(Uri uri, ContentValues values, String selection,
                      String[] selectionArgs) { return 0; }
}
