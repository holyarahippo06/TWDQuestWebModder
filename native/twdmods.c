#include <android/log.h>
#include <dlfcn.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

#define TAG "TWDMods"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

typedef struct {
    uint16_t* Data;
    int32_t ArrayNum;
    int32_t ArrayMax;
} FString;

typedef struct {
    FString* Data;
    int32_t ArrayNum;
    int32_t ArrayMax;
} TArray_FString;

typedef void* (*fn_Malloc_t)(size_t, uint32_t);
typedef void  (*fn_ResizeGrow_t)(TArray_FString*, int32_t);
typedef void  (*fn_GetPakFolders_t)(const uint16_t*, TArray_FString*);

static fn_Malloc_t        g_Malloc = NULL;
static fn_ResizeGrow_t    g_ResizeGrow = NULL;
static fn_GetPakFolders_t g_OrigGetPakFolders = NULL;
static char               g_Pkg[128] = {0};

static void mkdir_p(const char* path) {
    char tmp[256];
    snprintf(tmp, sizeof(tmp), "%s", path);
    for (char* p = tmp + 1; *p; p++) {
        if (*p == '/') {
            *p = '\0';
            mkdir(tmp, 0777);
            *p = '/';
        }
    }
    mkdir(tmp, 0777);
}

static void append_folder(TArray_FString* arr, const char* utf8) {
    int32_t len = (int32_t)strlen(utf8);
    if (len <= 0) return;

    int32_t oldNum = arr->ArrayNum;
    int32_t maxNum = arr->ArrayMax;
    arr->ArrayNum = oldNum + 1;
    if (oldNum >= maxNum) {
        g_ResizeGrow(arr, oldNum);
    }
    uint16_t* buf = (uint16_t*)g_Malloc((size_t)(len + 1) * sizeof(uint16_t), 0);
    for (int32_t i = 0; i <= len; i++) {
        buf[i] = (uint16_t)(unsigned char)utf8[i];
    }
    arr->Data[oldNum].Data = buf;
    arr->Data[oldNum].ArrayNum = len + 1;
    arr->Data[oldNum].ArrayMax = len + 1;
}

static void hook_GetPakFolders(const uint16_t* CmdLine, TArray_FString* OutFolders) {
    g_OrigGetPakFolders(CmdLine, OutFolders);

    const char* sub = strstr(g_Pkg, "CH2") ? "Ch2" : "Ch1";
    char path1[256], path2[256];
    snprintf(path1, sizeof(path1), "/sdcard/TWDMods/%s/", sub);
    snprintf(path2, sizeof(path2), "/sdcard/Android/data/%s/files/Mods/", g_Pkg[0] ? g_Pkg : "com.SDI.TWD");

    mkdir_p(path1);
    mkdir_p(path2);

    append_folder(OutFolders, path1);
    append_folder(OutFolders, path2);
    LOGI("Added mod pak folders: '%s' and '%s' (total folders=%d)", path1, path2, OutFolders->ArrayNum);
}

static int install_arm64_hook(void* target, void* replacement, void** orig_out) {
    uint32_t* tramp = (uint32_t*)mmap(NULL, 4096, PROT_READ | PROT_WRITE | PROT_EXEC,
                                      MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (tramp == MAP_FAILED) return -1;

    uint32_t* src = (uint32_t*)target;
    for (int i = 0; i < 4; i++) tramp[i] = src[i];
    tramp[4] = 0x58000050; // LDR X16, #8
    tramp[5] = 0xD61F0200; // BR X16
    uint64_t ret_addr = (uint64_t)((uint8_t*)target + 16);
    memcpy(&tramp[6], &ret_addr, sizeof(ret_addr));
    __builtin___clear_cache((char*)tramp, (char*)(tramp + 8));

    uintptr_t page = ((uintptr_t)target) & ~(uintptr_t)0xFFF;
    if (mprotect((void*)page, 0x2000, PROT_READ | PROT_WRITE | PROT_EXEC) != 0) {
        return -2;
    }

    src[0] = 0x58000050; // LDR X16, #8
    src[1] = 0xD61F0200; // BR X16
    uint64_t hook_addr = (uint64_t)replacement;
    memcpy(&src[2], &hook_addr, sizeof(hook_addr));
    __builtin___clear_cache((char*)src, (char*)(src + 4));
    mprotect((void*)page, 0x2000, PROT_READ | PROT_EXEC);

    *orig_out = (void*)tramp;
    return 0;
}

__attribute__((constructor))
static void twdmods_init(void) {
    FILE* f = fopen("/proc/self/cmdline", "rb");
    if (f) {
        size_t n = fread(g_Pkg, 1, sizeof(g_Pkg) - 1, f);
        g_Pkg[n] = '\0';
        fclose(f);
    }

    void* ue4 = dlopen("libUE4.so", RTLD_NOLOAD);
    if (!ue4) {
        LOGE("libUE4.so not loaded yet! Retrying via RTLD_NOW...");
        ue4 = dlopen("libUE4.so", RTLD_LAZY);
    }
    if (!ue4) {
        LOGE("Failed to open libUE4.so: %s", dlerror());
        return;
    }

    g_Malloc = (fn_Malloc_t)dlsym(ue4, "_ZN7FMemory6MallocEyj");
    g_ResizeGrow = (fn_ResizeGrow_t)dlsym(ue4, "_ZN6TArrayI7FString22TSizedDefaultAllocatorILi32EEE10ResizeGrowEi");
    void* target = dlsym(ue4, "_ZN16FPakPlatformFile13GetPakFoldersEPKDsR6TArrayI7FString22TSizedDefaultAllocatorILi32EEE");

    if (!g_Malloc || !g_ResizeGrow || !target) {
        LOGE("Missing symbol(s): Malloc=%p ResizeGrow=%p GetPakFolders=%p", g_Malloc, g_ResizeGrow, target);
        return;
    }

    int rc = install_arm64_hook(target, (void*)hook_GetPakFolders, (void**)&g_OrigGetPakFolders);
    LOGI("Hooked GetPakFolders at %p (rc=%d) for pkg='%s'", target, rc, g_Pkg);
}
