// Targeted fixes for Capacitor 8 plugins. Recheck these when updating the pinned versions.
// Apply on npm install/ci so Xcode and Gradle see the same sources on every machine.
import { readFileSync, writeFileSync } from 'node:fs';

function replaceOnce(path, before, after) {
  const file = new URL('../node_modules/' + path, import.meta.url);
  const source = readFileSync(file, 'utf8');
  if (!source.includes(before) && source.includes(after)) return;
  if (source.split(before).length !== 2) throw new Error('Review native compatibility fix in ' + path);
  writeFileSync(file, source.replace(before, after));
}

// AGP 9 supplies Kotlin itself. Match the other Capacitor plugins on older AGP.
replaceOnce('@capacitor/privacy-screen/android/build.gradle',
  "apply plugin: 'com.android.library'\napply plugin: 'org.jetbrains.kotlin.android'",
  "apply plugin: 'com.android.library'\nif (project.extensions.findByName('kotlin') == null) {\n    apply plugin: 'org.jetbrains.kotlin.android'\n}");

// Keep the plugin's existing error path for unsupported biometry (including Optic ID).
const sqlite = '@capacitor-community/sqlite/ios/Plugin/';
replaceOnce(sqlite + 'BiometricIDAuthentication.swift',
  '        @unknown default:\n            let msg = "Biometric type not implemented"',
  '        default:\n            let msg = "Biometric type not implemented"');

// ZIPFoundation 0.9.20 uses a throwing initializer. Keep the existing guard failures.
for (const [file, url] of [['UtilsFile', 'zipAsset'], ['UtilsDownloadFromHTTP', 'zipFile']]) {
  replaceOnce(sqlite + 'Utils/' + file + '.swift',
    `guard let archive = Archive(url: ${url}, accessMode: .read) else`,
    `guard let archive = try? Archive(url: ${url}, accessMode: .read, pathEncoding: nil) else`);
}

replaceOnce(sqlite + 'Utils/UtilsSQLCipher.swift',
  '        }\n        let curTime = UtilsDelete.getCurrentTimeAsInteger()\n        let returnCode: Int32 = sqlite3_exec',
  '        }\n        let returnCode: Int32 = sqlite3_exec');
replaceOnce(sqlite + 'Utils/UtilsSQLStatement.swift',
  '            let intParenthesisValue = mStmt.distance(from: mStmt.startIndex, to: closingParenthesisIndex)\n            let substringAfterValues',
  '            let substringAfterValues');
replaceOnce('@capacitor/filesystem/ios/Sources/FilesystemPlugin/LegacyFilesystemImplementation.swift',
  '        let responseType = call.getString("responseType", "text")\n        let connectTimeout',
  '        let connectTimeout');
