#[cfg(windows)]
mod directml;
#[cfg(windows)]
mod directml_graph;
mod preprocess;
mod tags;

use anyhow::{Context, Result, bail, ensure};
use ort::{
    environment::Environment,
    ep::{CUDA, cuda::ConvAlgorithmSearch},
    logging::LogLevel,
    session::Session,
    value::TensorRef,
};
use serde::{Deserialize, Serialize};
use std::{
    env, fs,
    io::{self, BufRead, BufWriter, Write},
    path::{Path, PathBuf},
    process::ExitCode,
};

struct Args {
    model_root: PathBuf,
    runtime: PathBuf,
    image: Option<PathBuf>,
    profile: Option<PathBuf>,
    skip_data_hash: bool,
    backend: Backend,
    check_backend: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Backend {
    Cuda,
    TensorRtMixed,
    TensorRtFp32,
    DirectMl,
    NvidiaDirectMl,
    AutoDirectMl,
}

impl Backend {
    fn uses_directml(self) -> bool {
        matches!(
            self,
            Self::DirectMl | Self::NvidiaDirectMl | Self::AutoDirectMl
        )
    }

    fn provider(self) -> &'static str {
        match self {
            Self::Cuda => "CUDAExecutionProvider",
            Self::TensorRtMixed | Self::TensorRtFp32 => "TensorrtExecutionProvider",
            Self::DirectMl | Self::NvidiaDirectMl | Self::AutoDirectMl => "DmlExecutionProvider",
        }
    }
}

fn arguments() -> Result<Args> {
    let mut args = env::args_os().skip(1);
    let (mut model_root, mut runtime, mut image, mut profile) = (None, None, None, None);
    let mut serve = false;
    let mut check_backend = false;
    let mut skip_data_hash = false;
    let mut backend = Backend::Cuda;
    while let Some(key) = args.next() {
        let slot = match key.to_str() {
            Some("--model-root") => &mut model_root,
            Some("--runtime-dir") => &mut runtime,
            Some("--image") => &mut image,
            Some("--profile-prefix") => &mut profile,
            Some("--backend") => {
                backend = match args.next().as_deref().and_then(|arg| arg.to_str()) {
                    Some("cuda") => Backend::Cuda,
                    Some("tensorrt-mixed") => Backend::TensorRtMixed,
                    Some("tensorrt-fp32") => Backend::TensorRtFp32,
                    Some("directml") => Backend::DirectMl,
                    Some("directml-nvidia") => Backend::NvidiaDirectMl,
                    Some("directml-auto") => Backend::AutoDirectMl,
                    _ => {
                        bail!(
                            "--backend expects cuda, tensorrt-mixed, tensorrt-fp32, directml, directml-nvidia or directml-auto"
                        )
                    }
                };
                continue;
            }
            Some("--serve") => {
                ensure!(!serve, "duplicate argument --serve");
                serve = true;
                continue;
            }
            Some("--check-backend") => {
                check_backend = true;
                continue;
            }
            Some("--skip-data-hash") => {
                skip_data_hash = true;
                continue;
            }
            _ => bail!("unknown argument {}", key.to_string_lossy()),
        };
        ensure!(
            slot.is_none(),
            "duplicate argument {}",
            key.to_string_lossy()
        );
        *slot = Some(PathBuf::from(
            args.next().context("missing argument value")?,
        ));
    }
    ensure!(
        u8::from(serve) + u8::from(image.is_some()) + u8::from(check_backend) == 1,
        "specify one of --image, --serve or --check-backend"
    );
    Ok(Args {
        model_root: model_root.context("missing --model-root")?,
        runtime: runtime.context("missing --runtime-dir")?,
        image,
        profile,
        skip_data_hash,
        backend,
        check_backend,
    })
}

#[cfg(windows)]
fn configure_dll_search(runtime: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows::{
        Win32::System::LibraryLoader::{
            AddDllDirectory, LOAD_LIBRARY_SEARCH_APPLICATION_DIR, LOAD_LIBRARY_SEARCH_SYSTEM32,
            LOAD_LIBRARY_SEARCH_USER_DIRS, SetDefaultDllDirectories,
        },
        core::PCWSTR,
    };
    let dir: Vec<u16> = runtime.as_os_str().encode_wide().chain(Some(0)).collect();
    // This worker owns the process. Its private runtime is registered before ORT
    // loads providers and cuDNN resolves its own delay-loaded dependencies.
    unsafe {
        SetDefaultDllDirectories(
            LOAD_LIBRARY_SEARCH_SYSTEM32
                | LOAD_LIBRARY_SEARCH_USER_DIRS
                | LOAD_LIBRARY_SEARCH_APPLICATION_DIR,
        )
        .context("SetDefaultDllDirectories failed")?;
        if AddDllDirectory(PCWSTR(dir.as_ptr())).is_null() {
            return Err(io::Error::last_os_error().into());
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn configure_dll_search(_: &Path) -> Result<()> {
    bail!("the imTage inference worker requires Windows")
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Output<'a> {
    model: &'static str,
    provider: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    cuda_kernel_events: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    directml_kernel_events: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tensorrt_kernel_events: Option<usize>,
    tags: Vec<tags::Tag<'a>>,
}

#[derive(Serialize)]
#[serde(untagged)]
enum BatchItem<'a> {
    Ok(Output<'a>),
    Err { error: String },
}

#[derive(Serialize)]
struct BatchOutput<'a> {
    results: Vec<BatchItem<'a>>,
}

#[derive(Deserialize)]
struct Request {
    images: Vec<PathBuf>,
    #[serde(default, rename = "selectedOnly")]
    selected_only: bool,
}

#[derive(Serialize)]
struct ErrorResponse {
    error: String,
}

#[inline]
fn ort_ok<T, R>(r: std::result::Result<T, ort::Error<R>>) -> Result<T>
where
    ort::Error: From<ort::Error<R>>,
{
    r.map_err(|e| anyhow::Error::from(ort::Error::from(e)))
}

struct Inference<'a> {
    args: &'a Args,
    environment: Environment,
    session: Option<(usize, Session)>,
    directml_adapter: Option<i32>,
    optimized_graph: Option<Vec<u8>>,
}

impl<'a> Inference<'a> {
    fn new(args: &'a Args, model_bytes: &[u8]) -> Result<Self> {
        let runtime = fs::canonicalize(&args.runtime).context("runtime directory unavailable")?;
        configure_dll_search(&runtime)?;
        let env = ort::init_from(runtime.join("onnxruntime.dll"))?
            .with_name("imtage-worker")
            .with_telemetry(false)
            .build()?;
        let directml_adapter = if args.backend.uses_directml() {
            #[cfg(windows)]
            {
                Some(directml::select_adapter(args.backend)?)
            }
            #[cfg(not(windows))]
            bail!("DirectML requires Windows");
        } else {
            None
        };
        #[cfg(windows)]
        let optimized_graph = if directml_adapter.is_some() {
            match directml_graph::optimize(model_bytes) {
                Ok(graph) => Some(graph),
                Err(error) => {
                    eprintln!("imtage-worker: using original DirectML graph: {error:#}");
                    None
                }
            }
        } else {
            None
        };
        #[cfg(not(windows))]
        let _ = model_bytes;
        #[cfg(not(windows))]
        let optimized_graph = None;
        Ok(Self {
            args,
            environment: env,
            session: None,
            directml_adapter,
            optimized_graph,
        })
    }

    fn session_for(&mut self, images: usize) -> Result<&mut Session> {
        let fixed = if self.directml_adapter.is_some() {
            images
        } else {
            0 // CUDA uses the original dynamic batch dimension.
        };
        if self
            .session
            .as_ref()
            .is_none_or(|(batch, _)| *batch != fixed)
        {
            // Release the current GPU graph before compiling another batch shape.
            drop(self.session.take());
            self.session = Some((fixed, self.open_session(fixed)?));
        }
        Ok(&mut self.session.as_mut().unwrap().1)
    }

    fn open_session(&self, batch: usize) -> Result<Session> {
        let mut options = ort_ok(Session::builder(&self.environment))?;
        options = ort_ok(options.with_log_level(LogLevel::Error))?;
        options = ort_ok(options.with_intra_threads(1))?;
        options = ort_ok(options.with_inter_threads(1))?;
        options = ort_ok(options.with_config_entry("session.intra_op.allow_spinning", "0"))?;
        options = ort_ok(options.with_config_entry("session.inter_op.allow_spinning", "0"))?;
        options = match self.args.backend {
            Backend::Cuda => ort_ok(
                options.with_execution_providers([CUDA::default()
                    .with_conv_algorithm_search(ConvAlgorithmSearch::Heuristic)
                    .build()
                    .error_on_failure()]),
            )?,
            Backend::TensorRtMixed | Backend::TensorRtFp32 => {
                let mixed = self.args.backend == Backend::TensorRtMixed;
                let mode = if mixed { "mixed" } else { "fp32" };
                let cache_root = env::var_os("IMTAGE_TRT_CACHE")
                    .map(PathBuf::from)
                    .or_else(|| {
                        let portable = self.args.runtime.join("engine-cache");
                        portable.is_dir().then_some(portable)
                    })
                    .or_else(|| {
                        env::var_os("LOCALAPPDATA")
                            .map(|p| PathBuf::from(p).join("imTage/trt-cache"))
                    })
                    .context("set IMTAGE_TRT_CACHE to a writable engine cache directory")?;
                // A runtime update or a precision change requires a new engine.
                let mut cache = cache_root.join("cl-v2_00-b1-8-strict").join(mode);
                for dll in ["onnxruntime.dll", "nvinfer_10.dll"] {
                    let file = fs::metadata(self.args.runtime.join(dll))?;
                    let stamp = file
                        .modified()?
                        .duration_since(std::time::UNIX_EPOCH)?
                        .as_nanos();
                    cache.push(format!("{}-{stamp}", file.len()));
                }
                fs::create_dir_all(&cache)?;
                let cache = cache.to_str().context("invalid TensorRT cache path")?;
                let trt = ort::ep::TensorRT::default()
                    .with_fp16(mixed)
                    .with_layer_norm_fp32_fallback(mixed)
                    .with_engine_cache(true)
                    .with_engine_cache_path(cache)
                    .with_timing_cache(true)
                    .with_timing_cache_path(cache)
                    .with_profile_min_shapes("pixel_values:1x3x384x384")
                    .with_profile_opt_shapes("pixel_values:8x3x384x384")
                    .with_profile_max_shapes("pixel_values:8x3x384x384")
                    .build()
                    .error_on_failure();
                ort_ok(options.with_execution_providers([
                    trt,
                    CUDA::default().with_tf32(false).build().error_on_failure(),
                ]))?
            }
            #[cfg(windows)]
            Backend::DirectMl | Backend::NvidiaDirectMl | Backend::AutoDirectMl => {
                let device_id = self.directml_adapter.context("missing DirectML adapter")?;
                options = ort_ok(options.with_parallel_execution(false))?;
                options = ort_ok(options.with_memory_pattern(false))?;
                // A fixed batch allows DirectML to fuse the model into a GPU graph.
                options = ort_ok(options.with_dimension_override("batch_size", batch as i64))?;
                ort_ok(
                    options.with_execution_providers([ort::ep::DirectML::default()
                        .with_device_id(device_id)
                        .build()
                        .error_on_failure()]),
                )?
            }
            #[cfg(not(windows))]
            Backend::DirectMl | Backend::NvidiaDirectMl | Backend::AutoDirectMl => {
                bail!("DirectML requires Windows")
            }
        };
        if let Some(prefix) = &self.args.profile {
            options = ort_ok(options.with_profiling(prefix))?;
        }
        let session = if let Some(graph) = &self.optimized_graph {
            let folder = std::path::absolute(&self.args.model_root)?;
            let folder = folder.to_str().context("invalid model directory")?;
            options = ort_ok(
                options.with_config_entry(
                    "session.model_external_initializers_file_folder_path",
                    folder,
                ),
            )?;
            options = ort_ok(options.with_config_entry("session.disable_cpu_ep_fallback", "1"))?;
            options.commit_from_memory(graph)?
        } else {
            options.commit_from_file(self.args.model_root.join("model.onnx"))?
        };
        ensure!(
            session.inputs().len() == 1 && session.outputs().len() == 1,
            "model_shape_mismatch"
        );
        if self.directml_adapter.is_some() {
            let graph = if self.optimized_graph.is_some() {
                "fused FP32"
            } else {
                "original FP32"
            };
            eprintln!("imtage-worker: DirectML fixed batch {batch}, {graph}");
        }
        Ok(session)
    }

    fn predict<'v>(
        &mut self,
        input: &[f32],
        tensor_batch: usize,
        vocab: &'v tags::Vocabulary,
        selected_only: bool,
    ) -> Result<Vec<Result<Vec<tags::Tag<'v>>>>> {
        // A driver can accept a graph and reject its operators on the first Run.
        // Retry the same inputs once with the original graph on that same adapter.
        loop {
            let result = (|| {
                let session = self.session_for(tensor_batch)?;
                let tensor = TensorRef::from_array_view((
                    [tensor_batch, 3, preprocess::SIDE, preprocess::SIDE],
                    &input[..tensor_batch * preprocess::ELEMENTS],
                ))?;
                let output = session.run(ort::inputs![tensor])?;
                let (shape, logits) = output[0].try_extract_tensor::<f32>()?;
                ensure!(
                    **shape == [tensor_batch as i64, tags::COUNT as i64],
                    "model_shape_mismatch"
                );
                Ok(logits
                    .chunks_exact(tags::COUNT)
                    .map(|row| tags::select_filtered(vocab, row, selected_only))
                    .collect())
            })();
            match result {
                Err(error) if self.optimized_graph.is_some() => {
                    eprintln!("imtage-worker: retrying original DirectML graph: {error:#}");
                    self.session = None;
                    self.optimized_graph = None;
                }
                other => return other,
            }
        }
    }
}

fn infer<'a>(
    inference: &mut Inference<'_>,
    vocab: &'a tags::Vocabulary,
    input: &[f32],
    selected_only: bool,
) -> Result<Output<'a>> {
    let mut rows = inference.predict(input, 1, vocab, selected_only)?;
    Ok(Output {
        model: "cl",
        provider: inference.args.backend.provider(),
        cuda_kernel_events: None,
        directml_kernel_events: None,
        tensorrt_kernel_events: None,
        tags: rows.pop().context("model_shape_mismatch")??,
    })
}

struct PreparedBatch {
    slots: Vec<Result<()>>,
    tensor: Vec<f32>,
    valid: usize,
}

fn prepare_into(paths: &[PathBuf], mut tensor: Vec<f32>) -> PreparedBatch {
    let need = paths.len() * preprocess::ELEMENTS;
    tensor.resize(need, 0.0);
    let mut slots: Vec<_> = paths.iter().map(|_| Ok(())).collect();
    let jobs = paths
        .iter()
        .zip(tensor.chunks_exact_mut(preprocess::ELEMENTS))
        .zip(slots.iter_mut());
    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .min(6)
        .min(paths.len());
    if threads <= 1 {
        for ((path, pixels), status) in jobs {
            *status = preprocess::tensor_into(path, pixels);
        }
    } else {
        // Each decoder owns a disjoint tensor row. The queue lock covers assignment only.
        let pending = std::sync::Mutex::new(jobs);
        let decode = || loop {
            let job = pending.lock().unwrap().next();
            let Some(((path, pixels), status)) = job else {
                break;
            };
            *status = preprocess::tensor_into(path, pixels);
        };
        std::thread::scope(|scope| {
            for _ in 1..threads {
                scope.spawn(&decode);
            }
            decode();
        });
    }
    let mut valid = 0;
    for (row, status) in slots.iter().enumerate() {
        if status.is_ok() {
            if row != valid {
                let width = preprocess::ELEMENTS;
                tensor.copy_within(row * width..(row + 1) * width, valid * width);
            }
            valid += 1;
        }
    }
    PreparedBatch {
        slots,
        tensor,
        valid,
    }
}

fn append_batch<'a>(
    inference: &mut Inference<'_>,
    vocab: &'a tags::Vocabulary,
    prepared: PreparedBatch,
    selected_only: bool,
    results: &mut Vec<BatchItem<'a>>,
) -> Result<Vec<f32>> {
    let valid = prepared.valid;
    let mut rows = if valid == 0 {
        Vec::new()
    } else {
        inference.predict(&prepared.tensor, valid, vocab, selected_only)?
    }
    .into_iter();
    for slot in prepared.slots {
        let tags = slot.and_then(|()| rows.next().context("model_shape_mismatch")?);
        results.push(match tags {
            Ok(tags) => BatchItem::Ok(Output {
                model: "cl",
                provider: inference.args.backend.provider(),
                cuda_kernel_events: None,
                directml_kernel_events: None,
                tensorrt_kernel_events: None,
                tags,
            }),
            Err(error) => BatchItem::Err {
                error: format!("{error:#}"),
            },
        });
    }
    Ok(prepared.tensor)
}

fn infer_batch<'a>(
    inference: &mut Inference<'_>,
    vocab: &'a tags::Vocabulary,
    paths: &[PathBuf],
    selected_only: bool,
    tensors: &std::sync::Mutex<Vec<Vec<f32>>>,
) -> Result<BatchOutput<'a>> {
    let mut results = Vec::with_capacity(paths.len());
    // DirectML uses a fixed single-image graph, TensorRT accepts 1..=8 and CUDA is dynamic.
    let limit = match inference.args.backend {
        _ if inference.directml_adapter.is_some() => 1,
        Backend::TensorRtMixed | Backend::TensorRtFp32 => 8,
        _ => paths.len().max(1),
    };
    let prepare = |chunk: &[PathBuf]| {
        let buf = tensors.lock().unwrap().pop().unwrap_or_default();
        prepare_into(chunk, buf)
    };
    let mut append = |prepared| -> Result<()> {
        let buf = append_batch(inference, vocab, prepared, selected_only, &mut results)?;
        tensors.lock().unwrap().push(buf);
        Ok(())
    };
    if paths.len() <= limit {
        append(prepare(paths))?;
    } else {
        // At most one tensor each in decode, in the channel, and on the GPU.
        // Keep those buffers across requests to avoid re-allocating every batch.
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        std::thread::scope(|scope| -> Result<()> {
            scope.spawn(move || {
                for chunk in paths.chunks(limit) {
                    if tx.send(prepare(chunk)).is_err() {
                        break;
                    }
                }
            });
            rx.into_iter().try_for_each(append)
        })?;
    }
    Ok(BatchOutput { results })
}

fn write_response(stdout: &mut impl Write, response: &impl Serialize) -> Result<()> {
    serde_json::to_writer(&mut *stdout, response)?;
    stdout.write_all(b"\n")?;
    stdout.flush()?;
    Ok(())
}

fn write_error(stdout: &mut impl Write, error: &anyhow::Error) -> Result<()> {
    write_response(
        stdout,
        &ErrorResponse {
            error: format!("{error:#}"),
        },
    )
}

fn serve(
    inference: &mut Inference<'_>,
    vocab: &tags::Vocabulary,
    stdout: &mut impl Write,
) -> Result<()> {
    let tensors = std::sync::Mutex::new(Vec::new());
    for line in io::stdin().lock().split(b'\n') {
        let req = match serde_json::from_slice::<Request>(&line?)
            .context("invalid inference request")
        {
            Ok(r) => r,
            Err(error) => {
                write_error(stdout, &error)?;
                continue;
            }
        };
        match infer_batch(inference, vocab, &req.images, req.selected_only, &tensors) {
            Ok(output) => write_response(stdout, &output)?,
            Err(error) => write_error(stdout, &error)?,
        }
    }
    if inference.args.profile.is_some() {
        if let Some((_, session)) = &mut inference.session {
            session.end_profiling()?;
        }
    }
    Ok(())
}

#[cfg(feature = "model-consent")]
fn require_model_consent() -> Result<()> {
    const LICENSE_SHA256: &str = "8251b26d8ffa77f159465216715f2f43bd06a28b9ef3c996f8c2cfcfca75cd69";
    let executable = env::current_exe()?;
    let receipt = executable
        .parent()
        .context("无法定位安装目录")?
        .join("licenses/model-consent.txt");
    let accepted = fs::read_to_string(receipt).unwrap_or_default();
    ensure!(
        accepted.trim() == LICENSE_SHA256,
        "尚未同意 CL Tagger v2 模型许可。请重新运行 imTage 安装器并明确同意。"
    );
    Ok(())
}

fn run() -> Result<()> {
    let args = arguments()?;
    if matches!(args.backend, Backend::TensorRtMixed | Backend::TensorRtFp32) {
        // Set before ORT or CUDA initializes. Both modes use full FP32 wherever
        // TensorRT chooses FP32, including the entire strict FP32 baseline.
        unsafe { env::set_var("NVIDIA_TF32_OVERRIDE", "0") };
    }
    #[cfg(feature = "model-consent")]
    require_model_consent()?;
    let input = if args.check_backend {
        Some(vec![0.0; preprocess::ELEMENTS])
    } else {
        args.image.as_deref().map(preprocess::tensor).transpose()?
    };
    let (model_bytes, vocab) = tags::verify(&args.model_root, args.skip_data_hash)?;
    let mut inference = Inference::new(&args, &model_bytes)?;
    drop(model_bytes);
    let mut stdout = BufWriter::new(io::stdout().lock());
    let Some(input) = input else {
        return serve(&mut inference, &vocab, &mut stdout);
    };

    let mut output = infer(&mut inference, &vocab, &input, args.check_backend)?;
    if args.profile.is_some() {
        let events: Vec<serde_json::Value> =
            serde_json::from_reader(fs::File::open(inference.session_for(1)?.end_profiling()?)?)?;
        let count = events
            .iter()
            .filter(|e| e["args"]["provider"] == output.provider)
            .count();
        match args.backend {
            Backend::TensorRtMixed | Backend::TensorRtFp32 => {
                ensure!(count > 0, "cl_tensorrt_execution_missing");
                output.tensorrt_kernel_events = Some(count);
            }
            Backend::Cuda => {
                ensure!(count > 0, "cl_cuda_execution_missing");
                output.cuda_kernel_events = Some(count);
            }
            Backend::DirectMl | Backend::NvidiaDirectMl | Backend::AutoDirectMl => {
                ensure!(count > 0, "cl_directml_execution_missing");
                output.directml_kernel_events = Some(count);
            }
        }
    }
    if !args.check_backend {
        write_response(&mut stdout, &output)?;
    }
    Ok(())
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("imtage-worker: {e:#}");
            ExitCode::FAILURE
        }
    }
}
