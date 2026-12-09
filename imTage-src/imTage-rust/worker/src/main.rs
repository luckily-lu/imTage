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
    DirectMl,
    NvidiaDirectMl,
    AutoDirectMl,
}

impl Backend {
    fn provider(self) -> &'static str {
        match self {
            Self::Cuda => "CUDAExecutionProvider",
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
                    Some("directml") => Backend::DirectMl,
                    Some("directml-nvidia") => Backend::NvidiaDirectMl,
                    Some("directml-auto") => Backend::AutoDirectMl,
                    _ => {
                        bail!("--backend expects cuda, directml, directml-nvidia or directml-auto")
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
        let directml_adapter = if args.backend != Backend::Cuda {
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
        valid_rows: usize,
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
                    .take(valid_rows)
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
    let mut rows = inference.predict(input, 1, 1, vocab, selected_only)?;
    Ok(Output {
        model: "cl",
        provider: inference.args.backend.provider(),
        cuda_kernel_events: None,
        directml_kernel_events: None,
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
    mut prepared: PreparedBatch,
    tensor_batch: usize,
    selected_only: bool,
    results: &mut Vec<BatchItem<'a>>,
) -> Result<Vec<f32>> {
    let valid = prepared.valid;
    let mut rows = if valid == 0 {
        Vec::new()
    } else {
        let pad_len = tensor_batch * preprocess::ELEMENTS;
        if prepared.tensor.len() < pad_len {
            prepared.tensor.resize(pad_len, 0.0);
        } else {
            // Zero any trailing padded rows beyond `valid`.
            prepared.tensor[valid * preprocess::ELEMENTS..pad_len].fill(0.0);
        }
        inference.predict(
            &prepared.tensor,
            tensor_batch,
            valid,
            vocab,
            selected_only,
        )?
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
    tensor_buf: &mut Vec<f32>,
) -> Result<BatchOutput<'a>> {
    let mut results = Vec::with_capacity(paths.len());
    if inference.directml_adapter.is_some() {
        // DirectML fused graph runs fastest and uses minimal VRAM at fixed batch 1; overlap CPU
        // decode of the next image with GPU inference of the current image.
        if paths.len() <= 1 {
            let prepared = prepare_into(paths, std::mem::take(tensor_buf));
            *tensor_buf = append_batch(inference, vocab, prepared, 1, selected_only, &mut results)?;
        } else {
            let (tx, rx) = std::sync::mpsc::sync_channel::<PreparedBatch>(2);
            let mut returned_buf = Vec::new();
            std::thread::scope(|scope| -> Result<()> {
                let first_buf = std::mem::take(tensor_buf);
                scope.spawn(move || {
                    let mut buf = first_buf;
                    for chunk in paths.chunks(1) {
                        let prepared = prepare_into(chunk, buf);
                        if tx.send(prepared).is_err() {
                            break;
                        }
                        buf = Vec::with_capacity(preprocess::ELEMENTS);
                    }
                });
                for prepared in rx {
                    returned_buf =
                        append_batch(inference, vocab, prepared, 1, selected_only, &mut results)?;
                }
                Ok(())
            })?;
            *tensor_buf = returned_buf;
        }
    } else {
        let prepared = prepare_into(paths, std::mem::take(tensor_buf));
        let valid = prepared.valid;
        *tensor_buf = append_batch(inference, vocab, prepared, valid, selected_only, &mut results)?;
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
    let mut tensor_buf = Vec::new();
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
        match infer_batch(
            inference,
            vocab,
            &req.images,
            req.selected_only,
            &mut tensor_buf,
        ) {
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
    #[cfg(feature = "model-consent")]
    require_model_consent()?;
    let input = if args.check_backend {
        Some(vec![0.0; preprocess::ELEMENTS])
    } else {
        args.image.as_deref().map(preprocess::tensor).transpose()?
    };
    let (model_bytes, vocab_bytes) = tags::verify(&args.model_root, args.skip_data_hash)?;
    let vocab = tags::Vocabulary::load(&vocab_bytes)?;
    drop(vocab_bytes);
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
