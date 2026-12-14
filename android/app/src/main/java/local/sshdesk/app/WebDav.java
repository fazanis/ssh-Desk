package local.sshdesk.app;

import android.content.SharedPreferences;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;
import okhttp3.Credentials;
import okhttp3.HttpUrl;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import org.json.JSONObject;

final class WebDav {
    private static final String STORAGE_KEY = "webdav.v1";
    private static final int MAX_BYTES = 4 * 1024 * 1024;
    private static final Pattern FILE = Pattern.compile("^(profiles|folders)-[a-f0-9-]{36}\\.json$");
    private static final MediaType JSON = MediaType.get("application/json");
    private static final OkHttpClient HTTP = new OkHttpClient.Builder()
        .followRedirects(false).followSslRedirects(false).callTimeout(20, TimeUnit.SECONDS).build();
    private final SharedPreferences preferences;
    private JSONObject current;

    WebDav(SharedPreferences preferences) {
        this.preferences = preferences;
    }

    private synchronized JSONObject load() throws Exception {
        if (current != null) return current;
        String encrypted = preferences.getString(STORAGE_KEY, null);
        if (encrypted == null) return null;
        try {
            return current = new JSONObject(LocalSecrets.decrypt(encrypted, STORAGE_KEY));
        } catch (Exception error) {
            throw new IOException("Не удалось открыть сохранённый доступ WebDAV. Подключитесь повторно.");
        }
    }

    Object account() throws Exception {
        JSONObject config = load();
        return config == null ? JSONObject.NULL : publicAccount(config);
    }

    JSONObject connect(JSONObject account, String password) throws Exception {
        HttpUrl url = HttpUrl.parse(account.getString("url").trim());
        String username = account.getString("username").trim();
        if (url == null || !url.isHttps() || !url.username().isEmpty() || !url.password().isEmpty()
                || url.query() != null || url.fragment() != null) {
            throw new IllegalArgumentException("Укажите HTTPS-адрес WebDAV без логина и пароля в ссылке");
        }
        if (username.isEmpty() || username.contains(":") || username.length() > 255
                || password.isEmpty() || password.length() > 4096) {
            throw new IllegalArgumentException("Проверьте логин и пароль WebDAV");
        }
        if (!url.encodedPath().endsWith("/")) url = url.newBuilder().addPathSegment("").build();
        JSONObject config = new JSONObject().put("url", url.toString()).put("username", username).put("password", password);
        list(config);
        synchronized (this) {
            String encrypted = LocalSecrets.encrypt(config.toString(), STORAGE_KEY);
            if (!preferences.edit().putString(STORAGE_KEY, encrypted).commit()) throw new IOException("Не удалось сохранить доступ WebDAV");
            current = config;
        }
        return publicAccount(config);
    }

    synchronized void disconnect() throws IOException {
        if (!preferences.edit().remove(STORAGE_KEY).commit()) throw new IOException("Не удалось отключить WebDAV");
        current = null;
    }

    String request(JSONObject operation) throws Exception {
        JSONObject config = load();
        if (config == null) throw new IOException("Сначала подключите WebDAV");
        String kind = operation.getString("kind");
        if ("list".equals(kind)) return list(config);
        if (!"read".equals(kind) && !"write".equals(kind)) throw new IllegalArgumentException("Неизвестная операция WebDAV");
        String file = operation.getString("file");
        if (!FILE.matcher(file).matches()) throw new IllegalArgumentException("Недопустимый файл синхронизации");
        boolean write = "write".equals(kind);
        try (Response response = send(config, write ? "PUT" : "GET", file, write ? operation.getString("content") : null)) {
            if (!response.isSuccessful()) throw new IOException("Ошибка WebDAV (" + response.code() + ")");
            return write ? "" : text(response);
        }
    }

    private static JSONObject publicAccount(JSONObject config) throws Exception {
        return new JSONObject().put("url", config.getString("url")).put("username", config.getString("username"));
    }

    private static Response send(JSONObject config, String method, String file, String content) throws Exception {
        HttpUrl target = HttpUrl.get(config.getString("url")).resolve("ssh-desk-sync-v1/" + (file == null ? "" : file));
        Request.Builder request = new Request.Builder().url(target).header("Authorization",
            Credentials.basic(config.getString("username"), config.getString("password"), StandardCharsets.UTF_8));
        RequestBody body = null;
        if ("PROPFIND".equals(method)) request.header("Depth", "1");
        if ("PUT".equals(method)) {
            byte[] data = content.getBytes(StandardCharsets.UTF_8);
            if (data.length > MAX_BYTES) throw new IOException("Слишком большой файл синхронизации");
            request.header("If-None-Match", "*");
            body = RequestBody.create(data, JSON);
        }
        return HTTP.newCall(request.method(method, body).build()).execute();
    }

    private static String list(JSONObject config) throws Exception {
        try (Response response = send(config, "PROPFIND", null, null)) {
            if (response.code() == 207) return text(response);
            if (response.code() != 404) throw new IOException("Не удалось открыть папку WebDAV (" + response.code() + ")");
        }
        try (Response created = send(config, "MKCOL", null, null)) {
            if (!created.isSuccessful() && created.code() != 405) throw new IOException("Не удалось создать папку WebDAV (" + created.code() + ")");
        }
        try (Response response = send(config, "PROPFIND", null, null)) {
            if (response.code() != 207) throw new IOException("Не удалось открыть папку WebDAV (" + response.code() + ")");
            return text(response);
        }
    }

    private static String text(Response response) throws IOException {
        if (response.body() == null) return "";
        var result = new ByteArrayOutputStream();
        try (var source = response.body().byteStream()) {
            byte[] buffer = new byte[8192];
            for (int count; (count = source.read(buffer)) != -1;) {
                if (result.size() + count > MAX_BYTES) throw new IOException("Слишком большой ответ WebDAV");
                result.write(buffer, 0, count);
            }
        }
        return new String(result.toByteArray(), StandardCharsets.UTF_8);
    }
}
