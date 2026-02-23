# Android Build Errors - Fix Guide

## Issue
You're seeing Java build errors in your IDE (VS Code/Cursor) related to Capacitor:
- `The import com.getcapacitor.BridgeActivity cannot be resolved`
- `The project cannot be built since its build path is incomplete`

## Root Cause
These are **IDE indexing errors**, not actual build problems. The Android project builds successfully with Gradle, but the IDE's Java language server hasn't properly indexed the Capacitor dependencies.

## ✅ Solution: Reload IDE Project

### Option 1: Reload Window (Recommended)
1. Press `Ctrl+Shift+P` (or `Cmd+Shift+P` on Mac)
2. Type: `Developer: Reload Window`
3. Press Enter
4. Wait for Java language server to finish indexing (check bottom status bar)

### Option 2: Close and Reopen Project
1. Close VS Code/Cursor completely
2. Reopen the project folder
3. Wait for Java language server to index dependencies

### Option 3: Clean Java Language Server Workspace
1. Press `Ctrl+Shift+P` (or `Cmd+Shift+P` on Mac)
2. Type: `Java: Clean Java Language Server Workspace`
3. Select `Reload and delete`
4. Wait for re-indexing

## ✅ Verify Build Works

The actual build works fine. Verify with:

```bash
cd "/home/camo/Kimi_Agent_Kyra Performance & SecurityV2/kyra/chat_ui"
npm run android:sync
# Or manually:
cd android
./gradlew clean build
```

**Last build result**: ✅ `BUILD SUCCESSFUL in 4m 2s` (269 tasks)

## Why This Happens

1. **Capacitor sync** updates Android native files
2. **IDE Java language server** doesn't automatically detect Gradle dependency changes
3. **Actual Gradle build** works because it downloads dependencies correctly

## Prevention

### Auto-sync on build
The project is already configured to auto-sync before Android builds:
```json
"scripts": {
  "android:sync": "npm run build && npx cap sync android"
}
```

### Refresh IDE after sync
After running `npm run android:sync`, reload the IDE window if you see Java errors.

## APK Location

After successful build, find your APK at:
```
kyra/chat_ui/android/app/build/outputs/apk/debug/app-debug.apk
kyra/chat_ui/android/app/build/outputs/apk/release/app-release.apk
```

## Quick Commands Reference

```bash
# Full sync and build
npm run android:sync

# Just build (no sync)
cd android && ./gradlew build

# Build debug APK
npm run android:apk:debug

# Clean and rebuild
cd android && ./gradlew clean build

# Open in Android Studio
npm run android:open
```

## Android Studio Users

If using Android Studio instead of VS Code/Cursor:

1. **File** → **Invalidate Caches / Restart**
2. **File** → **Sync Project with Gradle Files**
3. Wait for indexing to complete

## Status

- ✅ Gradle build: **WORKING**
- ✅ Capacitor sync: **WORKING**
- ⚠️ IDE indexing: **Needs reload** (cosmetic only)

---

**Last Updated**: 2026-02-23  
**Build Status**: ✅ SUCCESSFUL (269 tasks, 4m 2s)
