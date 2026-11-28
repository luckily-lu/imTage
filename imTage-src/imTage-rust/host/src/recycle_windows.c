#define COBJMACROS
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shellapi.h>
#include <shobjidl.h>
#include <stdint.h>
#include <stdlib.h>
#include <wchar.h>

enum recycle_result {
    recycle_ok,
    recycle_unsupported,
    recycle_source_changed,
    recycle_failed
};

typedef struct recycle_sink {
    IFileOperationProgressSink iface;
    LONG refs;
    BY_HANDLE_FILE_INFORMATION expected;
    const wchar_t *path;
    enum recycle_result result;
    BOOL confirmed;
} recycle_sink;

static ULONG STDMETHODCALLTYPE sink_add_ref(IFileOperationProgressSink *self) {
    return InterlockedIncrement(&((recycle_sink *)self)->refs);
}

static ULONG STDMETHODCALLTYPE sink_release(IFileOperationProgressSink *self) {
    return InterlockedDecrement(&((recycle_sink *)self)->refs);
}

static HRESULT STDMETHODCALLTYPE sink_query_interface(IFileOperationProgressSink *self, REFIID id, void **out) {
    if (!out) return E_POINTER;
    *out = NULL;
    if (!IsEqualIID(id, &IID_IUnknown) && !IsEqualIID(id, &IID_IFileOperationProgressSink)) {
        return E_NOINTERFACE;
    }
    *out = self;
    sink_add_ref(self);
    return S_OK;
}

static BOOL same_file(const BY_HANDLE_FILE_INFORMATION *a, const BY_HANDLE_FILE_INFORMATION *b) {
    return a->dwVolumeSerialNumber == b->dwVolumeSerialNumber &&
           a->nFileIndexHigh == b->nFileIndexHigh && a->nFileIndexLow == b->nFileIndexLow &&
           a->nFileSizeHigh == b->nFileSizeHigh && a->nFileSizeLow == b->nFileSizeLow &&
           CompareFileTime(&a->ftLastWriteTime, &b->ftLastWriteTime) == 0;
}

static BOOL check_file(const wchar_t *path, const BY_HANDLE_FILE_INFORMATION *expected) {
    HANDLE file = CreateFileW(path, FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    if (file == INVALID_HANDLE_VALUE) return FALSE;
    BY_HANDLE_FILE_INFORMATION actual;
    BOOL ok = GetFileInformationByHandle(file, &actual) &&
        !(actual.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) &&
        same_file(expected, &actual);
    CloseHandle(file);
    return ok;
}

static HRESULT STDMETHODCALLTYPE sink_pre_delete(IFileOperationProgressSink *self, DWORD flags, IShellItem *item) {
    recycle_sink *sink = (recycle_sink *)self;
    if (!(flags & TSF_DELETE_RECYCLE_IF_POSSIBLE)) {
        sink->result = recycle_unsupported;
        return E_ABORT;
    }
    PWSTR path = NULL;
    HRESULT hr = IShellItem_GetDisplayName(item, SIGDN_FILESYSPATH, &path);
    BOOL matches = SUCCEEDED(hr) && path &&
        CompareStringOrdinal(path, -1, sink->path, -1, TRUE) == CSTR_EQUAL &&
        check_file(path, &sink->expected);
    CoTaskMemFree(path);
    if (!matches) {
        sink->result = recycle_source_changed;
        return E_ABORT;
    }
    return S_OK;
}

static HRESULT STDMETHODCALLTYPE sink_post_delete(IFileOperationProgressSink *self, DWORD flags,
    IShellItem *item, HRESULT result, IShellItem *recycled_item) {
    recycle_sink *sink = (recycle_sink *)self;
    // PostDeleteItem documents a NULL result item for a permanent deletion.
    sink->confirmed = SUCCEEDED(result) && recycled_item != NULL;
    return S_OK;
}

static HRESULT STDMETHODCALLTYPE sink_start(IFileOperationProgressSink *self) { return S_OK; }
static HRESULT STDMETHODCALLTYPE sink_finish(IFileOperationProgressSink *self, HRESULT result) { return S_OK; }
static HRESULT STDMETHODCALLTYPE sink_progress(IFileOperationProgressSink *self, UINT total, UINT done) { return S_OK; }
static HRESULT STDMETHODCALLTYPE sink_pre_rename(IFileOperationProgressSink *self, DWORD flags, IShellItem *item, LPCWSTR name) { return E_ABORT; }
static HRESULT STDMETHODCALLTYPE sink_post_rename(IFileOperationProgressSink *self, DWORD flags, IShellItem *item, LPCWSTR name, HRESULT result, IShellItem *created) { return E_ABORT; }
static HRESULT STDMETHODCALLTYPE sink_pre_transfer(IFileOperationProgressSink *self, DWORD flags, IShellItem *item, IShellItem *dest, LPCWSTR name) { return E_ABORT; }
static HRESULT STDMETHODCALLTYPE sink_post_transfer(IFileOperationProgressSink *self, DWORD flags, IShellItem *item, IShellItem *dest, LPCWSTR name, HRESULT result, IShellItem *created) { return E_ABORT; }
static HRESULT STDMETHODCALLTYPE sink_post_new(IFileOperationProgressSink *self, DWORD flags, IShellItem *dest, LPCWSTR name, LPCWSTR template_name, DWORD attrs, HRESULT result, IShellItem *created) { return E_ABORT; }

static IFileOperationProgressSinkVtbl recycle_vtable = {
    .QueryInterface = sink_query_interface,
    .AddRef = sink_add_ref,
    .Release = sink_release,
    .StartOperations = sink_start,
    .FinishOperations = sink_finish,
    .PreRenameItem = sink_pre_rename,
    .PostRenameItem = sink_post_rename,
    .PreMoveItem = sink_pre_transfer,
    .PostMoveItem = sink_post_transfer,
    .PreCopyItem = sink_pre_transfer,
    .PostCopyItem = sink_post_transfer,
    .PreDeleteItem = sink_pre_delete,
    .PostDeleteItem = sink_post_delete,
    .PreNewItem = sink_pre_rename,
    .PostNewItem = sink_post_new,
    .UpdateProgress = sink_progress,
    .ResetTimer = sink_start,
    .PauseTimer = sink_start,
    .ResumeTimer = sink_start,
};

static enum recycle_result recycle_shell(const wchar_t *path, const BY_HANDLE_FILE_INFORMATION *expected) {
    HRESULT hr = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
    if (FAILED(hr)) return recycle_failed;
    IFileOperation *operation = NULL;
    IShellItem *item = NULL;
    recycle_sink sink = {.iface = {&recycle_vtable}, .refs = 1, .expected = *expected,
        .path = path, .result = recycle_failed};
    hr = CoCreateInstance(&CLSID_FileOperation, NULL, CLSCTX_INPROC_SERVER,
        &IID_IFileOperation, (void **)&operation);
    if (SUCCEEDED(hr)) {
        // FOFX_RECYCLEONDELETE requests Recycle Bin semantics. Never approve a
        // permanent-delete prompt via FOF_NOCONFIRMATION or retry without it.
        hr = IFileOperation_SetOperationFlags(operation, FOFX_RECYCLEONDELETE |
            FOF_ALLOWUNDO | FOF_SILENT | FOF_NOERRORUI | FOFX_EARLYFAILURE |
            FOF_NO_CONNECTED_ELEMENTS | FOF_NORECURSION);
    }
    if (SUCCEEDED(hr)) {
        hr = SHCreateItemFromParsingName(path, NULL, &IID_IShellItem, (void **)&item);
    }
    if (SUCCEEDED(hr)) hr = IFileOperation_DeleteItem(operation, item, &sink.iface);
    if (SUCCEEDED(hr)) hr = IFileOperation_PerformOperations(operation);
    BOOL aborted = TRUE;
    if (SUCCEEDED(hr) && SUCCEEDED(IFileOperation_GetAnyOperationsAborted(operation, &aborted)) &&
        !aborted && sink.confirmed) {
        sink.result = recycle_ok;
    }
    if (item) IShellItem_Release(item);
    if (operation) IFileOperation_Release(operation);
    CoUninitialize();
    return sink.result;
}

enum recycle_result imtage_system_recycle(const wchar_t *path, uintptr_t pinned) {
    size_t n = wcslen(path);
    // UNC paths and non-fixed drives do not share reliable local Recycle Bin semantics.
    if (n < 4 || path[1] != L':' || path[2] != L'\\') return recycle_unsupported;
    wchar_t volume[] = {path[0], L':', L'\\', L'\0'};
    if (GetDriveTypeW(volume) != DRIVE_FIXED) return recycle_unsupported;
    SHQUERYRBINFO bin = {.cbSize = sizeof(bin)};
    if (FAILED(SHQueryRecycleBinW(volume, &bin))) return recycle_unsupported;

    BY_HANDLE_FILE_INFORMATION expected;
    if (!GetFileInformationByHandle((HANDLE)pinned, &expected)) return recycle_source_changed;

    wchar_t *prefix = _wcsdup(path);
    HANDLE *directories = calloc(n, sizeof(*directories));
    if (!prefix || !directories) {
        free(prefix);
        free(directories);
        return recycle_failed;
    }
    size_t count = 0;
    enum recycle_result result = recycle_source_changed;
    // Reject and pin every parent component. The Shell accepts a path rather
    // than a handle, so a junction replacement must not redirect that path.
    for (wchar_t *slash = wcschr(prefix + 3, L'\\'); slash; slash = wcschr(slash + 1, L'\\')) {
        *slash = L'\0';
        HANDLE directory = CreateFileW(prefix, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE,
            NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
        *slash = L'\\';
        if (directory == INVALID_HANDLE_VALUE) goto done;
        directories[count++] = directory;
        BY_HANDLE_FILE_INFORMATION info;
        if (!GetFileInformationByHandle(directory, &info) ||
            !(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) ||
            (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) goto done;
    }
    if (check_file(path, &expected)) result = recycle_shell(path, &expected);
done:
    while (count) CloseHandle(directories[--count]);
    free(directories);
    free(prefix);
    return result;
}
