#[cfg(windows)]
mod directml;
#[cfg(windows)]
mod directml_graph;
mod preprocess;
mod tags;

use anyhow::{Context, Result, bail, ensure};
use ort::{
    environment::Environment, ep::CUDA, logging::LogLevel, session::Session, value::TensorRef,
};
use serde::{Deserialize, Serialize};
use std::{
    env, fs,
    io::{self, BufRead, Write},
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
    use windows_sys::Win32::System::LibraryLoader::{
        AddDllDirectory, LOAD_LIBRARY_SEARCH_APPLICATION_DIR, LOAD_LIBRARY_SEARCH_SYSTEM32,
        LOAD_LIBRARY_SEARCH_USER_DIRS, SetDefaultDllDirectories,
    };
    let dir: Vec<u16> = runtime.as_os_str().encode_wide().chain(Some(0)).collect();
    // This worker owns the process. Its private runtime is registered before ORT
    // loads providers and cuDNN resolves its own delay-loaded dependencies.
    unsafe {
        if SetDefaultDllDirectories(
            LOAD_LIBRARY_SEARCH_SYSTEM32
                | LOAD_LIBRARY_SEARCH_USER_DIRS
                | LOAD_LIBRARY_SEARCH_APPLICATION_DIR,
        ) == 0
            || AddDllDirectory(dir.as_ptr()).is_null()
        {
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
#[serde(untagged)]
enum Request {
    Batch {
        images: Vec<PathBuf>,
        #[serde(default, rename = "selectedOnly")]
        selected_only: bool,
    },
    Single {
        image: PathBuf,
    },
}

#[derive(Serialize)]
struct ErrorResponse {
    error: String,
}

struct Inference<'a> {
    args: &'a Args,
    environment: Environment,
    session: Option<(usize, Session)>,
    backend: Backend,
    directml_adapter: Option<i32>,
    optimized_graph: Option<Vec<u8>>,
}

impl<'a> Inference<'a> {
    fn new(args: &'a Args) -> Result<Self> {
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
            match directml_graph::optimize(&args.model_root.join("model.onnx")) {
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
        let optimized_graph = None;
        Ok(Self {
            args,
            environment: env,
            session: None,
            backend: args.backend,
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
        let mut options = Session::builder(&self.environment)?
            .with_log_level(LogLevel::Error)
            .map_err(ort::Error::<()>::from)?
            .with_intra_threads(2)
            .map_err(ort::Error::<()>::from)?
            .with_inter_threads(1)
            .map_err(ort::Error::<()>::from)?;
        options = match self.backend {
            Backend::Cuda => options
                .with_execution_providers([CUDA::default().build().error_on_failure()])
                .map_err(ort::Error::<()>::from)?,
            Backend::TensorRtMixed | Backend::TensorRtFp32 => {
                let mixed = self.backend == Backend::TensorRtMixed;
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
                options
                    .with_execution_providers([
                        trt,
                        CUDA::default().with_tf32(false).build().error_on_failure(),
                    ])
                    .map_err(ort::Error::<()>::from)?
            }
            #[cfg(windows)]
            Backend::DirectMl | Backend::NvidiaDirectMl | Backend::AutoDirectMl => options
                .with_parallel_execution(false)
                .map_err(ort::Error::<()>::from)?
                .with_memory_pattern(false)
                .map_err(ort::Error::<()>::from)?
                // A fixed batch allows DirectML to fuse the model into a GPU graph.
                .with_dimension_override("batch_size", batch as i64)
                .map_err(ort::Error::<()>::from)?
                .with_execution_providers([ort::ep::DirectML::default()
                    .with_device_id(self.directml_adapter.context("missing DirectML adapter")?)
                    .build()
                    .error_on_failure()])
                .map_err(ort::Error::<()>::from)?,
            #[cfg(not(windows))]
            Backend::DirectMl | Backend::NvidiaDirectMl | Backend::AutoDirectMl => {
                bail!("DirectML requires Windows")
            }
        };
        if let Some(prefix) = &self.args.profile {
            options = options
                .with_profiling(prefix)
                .map_err(ort::Error::<()>::from)?;
        }
        let session = if let Some(graph) = &self.optimized_graph {
            let folder = std::path::absolute(&self.args.model_root)?;
            let folder = folder.to_str().context("invalid model directory")?;
            options
                .with_config_entry(
                    "session.model_external_initializers_file_folder_path",
                    folder,
                )
                .map_err(ort::Error::<()>::from)?
                .with_config_entry("session.disable_cpu_ep_fallback", "1")
                .map_err(ort::Error::<()>::from)?
                .commit_from_memory(graph)?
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
        batch: usize,
        vocab: &'v tags::Vocabulary,
        selected_only: bool,
    ) -> Result<Vec<Result<Vec<tags::Tag<'v>>>>> {
        // A driver can accept a graph and reject its operators on the first Run.
        // Retry the same inputs once with the original graph on that same adapter.
        loop {
            let result = (|| {
                let session = self.session_for(batch)?;
                let tensor = TensorRef::from_array_view((
                    [batch, 3, preprocess::SIDE, preprocess::SIDE],
                    input,
                ))?;
                let output = session.run(ort::inputs![tensor])?;
                let (shape, logits) = output[0].try_extract_tensor::<f32>()?;
                ensure!(
                    **shape == [batch as i64, tags::COUNT as i64],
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
    input: Vec<f32>,
    selected_only: bool,
) -> Result<Output<'a>> {
    let mut rows = inference.predict(&input, 1, vocab, selected_only)?;
    Ok(Output {
        model: "cl",
        provider: inference.backend.provider(),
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

fn prepare(paths: &[PathBuf]) -> PreparedBatch {
    let mut tensor = vec![0.0; paths.len() * preprocess::ELEMENTS];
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
    tensor.truncate(valid * preprocess::ELEMENTS);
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
) -> Result<()> {
    let batch = prepared.valid;
    let mut rows = if batch == 0 {
        Vec::new()
    } else {
        inference.predict(&prepared.tensor, batch, vocab, selected_only)?
    }
    .into_iter();
    for slot in prepared.slots {
        let tags = slot.and_then(|()| rows.next().context("model_shape_mismatch")?);
        results.push(match tags {
            Ok(tags) => BatchItem::Ok(Output {
                model: "cl",
                provider: inference.backend.provider(),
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
    Ok(())
}

fn infer_batch<'a>(
    inference: &mut Inference<'_>,
    vocab: &'a tags::Vocabulary,
    paths: &[PathBuf],
    selected_only: bool,
) -> Result<BatchOutput<'a>> {
    let mut results = Vec::with_capacity(paths.len());
    if inference.directml_adapter.is_some() && paths.len() > 1 {
        // One fixed FP32 graph handles every request length. Decode ahead on at most
        // two CPU lanes. Receive in input order; only this thread touches the GPU.
        let lanes = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1)
            .min(2);
        std::thread::scope(|scope| -> Result<()> {
            let mut receivers = Vec::with_capacity(lanes);
            for lane in 0..lanes {
                let (tx, rx) = std::sync::mpsc::sync_channel(1);
                receivers.push(rx);
                scope.spawn(move || {
                    for path in paths.iter().skip(lane).step_by(lanes) {
                        if tx.send(prepare(std::slice::from_ref(path))).is_err() {
                            break;
                        }
                    }
                });
            }
            for i in 0..paths.len() {
                let prepared = receivers[i % lanes]
                    .recv()
                    .context("image decoder stopped")?;
                append_batch(inference, vocab, prepared, selected_only, &mut results)?;
            }
            Ok(())
        })?;
    } else {
        let limit = match inference.backend {
            Backend::TensorRtMixed | Backend::TensorRtFp32 => 8,
            _ => paths.len().max(1),
        };
        for chunk in paths.chunks(limit) {
            append_batch(
                inference,
                vocab,
                prepare(chunk),
                selected_only,
                &mut results,
            )?;
        }
    }
    Ok(BatchOutput { results })
}

fn write_response(stdout: &mut impl Write, response: &impl Serialize) -> Result<()> {
    serde_json::to_writer(&mut *stdout, response)?;
    writeln!(stdout)?;
    stdout.flush()?;
    Ok(())
}

fn serve(
    inference: &mut Inference<'_>,
    vocab: &tags::Vocabulary,
    stdout: &mut impl Write,
) -> Result<()> {
    for line in io::stdin().lock().split(b'\n') {
        let req =
            match serde_json::from_slice::<Request>(&line?).context("invalid inference request") {
                Ok(r) => r,
                Err(error) => {
                    write_response(
                        stdout,
                        &ErrorResponse {
                            error: format!("{error:#}"),
                        },
                    )?;
                    continue;
                }
            };
        match req {
            Request::Single { image } => {
                let res = preprocess::tensor(&image)
                    .and_then(|input| infer(inference, vocab, input, false));
                match res {
                    Ok(output) => write_response(stdout, &output)?,
                    Err(error) => write_response(
                        stdout,
                        &ErrorResponse {
                            error: format!("{error:#}"),
                        },
                    )?,
                }
            }
            Request::Batch {
                images,
                selected_only,
            } => match infer_batch(inference, vocab, &images, selected_only) {
                Ok(output) => write_response(stdout, &output)?,
                Err(error) => write_response(
                    stdout,
                    &ErrorResponse {
                        error: format!("{error:#}"),
                    },
                )?,
            },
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
    #[cfg(windows)]
    if env::args_os()
        .skip(1)
        .eq([std::ffi::OsString::from("--recommend-backend")])
    {
        return directml::recommend_backend();
    }
    let args = arguments()?;
    if matches!(args.backend, Backend::TensorRtMixed | Backend::TensorRtFp32) {
        // Set before ORT or CUDA initializes. Both modes use full FP32 wherever
        // TensorRT chooses FP32, including the entire strict FP32 baseline.
        unsafe { env::set_var("NVIDIA_TF32_OVERRIDE", "0") };
    }
    #[cfg(feature = "model-consent")]
    require_model_consent()?;
    let input = if args.check_backend {
        Some(vec![0.0; 3 * preprocess::SIDE * preprocess::SIDE])
    } else {
        args.image.as_deref().map(preprocess::tensor).transpose()?
    };
    tags::verify(&args.model_root, args.skip_data_hash)?;
    let vocab = tags::Vocabulary::load(&args.model_root)?;
    let mut inference = Inference::new(&args)?;
    let mut stdout = io::stdout().lock();
    let Some(input) = input else {
        return serve(&mut inference, &vocab, &mut stdout);
    };

    let mut output = infer(&mut inference, &vocab, input, args.check_backend)?;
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
