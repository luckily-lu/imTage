//! Equivalent FP32 operators for the SHA-verified CL Tagger v2_00 export.
//! Only graph metadata is rewritten. ORT reads the original external weights.
use anyhow::{Context, Result, ensure};
use onnx_protobuf::{
    AttributeProto, GraphProto, Message, ModelProto, NodeProto, OperatorSetIdProto, TensorProto,
    attribute_proto::AttributeType, tensor_proto::DataType,
};
use std::{collections::HashSet, path::Path};

fn node(op: &str, inputs: &[&str], output: &str) -> NodeProto {
    NodeProto {
        name: output.to_owned(),
        op_type: op.to_owned(),
        input: inputs.iter().map(|s| (*s).to_owned()).collect(),
        output: vec![output.to_owned()],
        ..Default::default()
    }
}

fn attention(prefix: &str, output: &str) -> NodeProto {
    let projection = |kind| format!("{prefix}/{kind}_proj/Add_output_0");
    let mut op = node(
        "MultiHeadAttention",
        &[&projection("q"), &projection("k"), &projection("v")],
        output,
    );
    op.domain = "com.microsoft".into();
    op.attribute.push(AttributeProto {
        name: "num_heads".into(),
        type_: AttributeType::INT.into(),
        i: 16,
        ..Default::default()
    });
    op
}

fn gelu(graph: &mut GraphProto, prefix: &str, output: &str) {
    // Original tanh GELU, using (1 + tanh(z))/2 == sigmoid(2*z).
    let x = format!("{prefix}/fc1/Add_output_0");
    let mut intermediate = |suffix: &str, op, inputs: &[&str]| {
        let result = format!("{prefix}/imtage_{suffix}");
        graph.node.push(node(op, inputs, &result));
        result
    };
    let square = intermediate("square", "Mul", &[&x, &x]);
    let cubic = intermediate("coefficient", "Mul", &[&square, "imtage_gelu_cubic"]);
    let factor = intermediate("factor", "Add", &[&cubic, "imtage_gelu_one"]);
    let poly = intermediate("poly", "Mul", &[&factor, &x]);
    let scaled = intermediate("scaled", "Mul", &[&poly, "imtage_gelu_scale"]);
    let gate = intermediate("gate", "Sigmoid", &[&scaled]);
    graph.node.push(node("Mul", &[&x, &gate], output));
}

pub fn optimize(path: &Path) -> Result<Vec<u8>> {
    let mut model = ModelProto::parse_from_bytes(&std::fs::read(path)?)?;
    let graph = model.graph.as_mut().context("CL graph is missing")?;
    let mut counts = (0, 0);
    for op in std::mem::take(&mut graph.node) {
        if let Some(prefix) = op
            .name
            .strip_suffix("/Reshape_3")
            .filter(|s| s.ends_with("/self_attn"))
        {
            ensure!(
                op.op_type == "Reshape" && op.output.len() == 1,
                "unexpected CL attention"
            );
            graph.node.push(attention(prefix, &op.output[0]));
            counts.0 += 1;
        } else if let Some(prefix) = op.name.strip_suffix("/activation_fn/Mul_5") {
            ensure!(
                op.op_type == "Mul" && op.output.len() == 1,
                "unexpected CL GELU"
            );
            gelu(graph, prefix, &op.output[0]);
            counts.1 += 1;
        } else {
            graph.node.push(op);
        }
    }
    ensure!(counts == (27, 28), "unsupported CL graph layout");
    // Drop the replaced shape, attention and activation nodes in reverse topological order.
    let mut live: HashSet<String> = graph.output.iter().map(|v| v.name.clone()).collect();
    graph.node.reverse();
    graph.node.retain(|n| {
        let used = n.output.iter().any(|x| live.contains(x));
        if used {
            live.extend(n.input.iter().cloned());
        }
        used
    });
    graph.node.reverse();
    graph.value_info.retain(|v| live.contains(&v.name));
    for (name, value) in [
        ("imtage_gelu_cubic", 0.044715_f32),
        ("imtage_gelu_one", 1.0),
        ("imtage_gelu_scale", 1.595_769_2_f32),
    ] {
        graph.initializer.push(TensorProto {
            name: name.into(),
            data_type: DataType::FLOAT as i32,
            raw_data: value.to_le_bytes().to_vec(),
            ..Default::default()
        });
    }
    model.opset_import.push(OperatorSetIdProto {
        domain: "com.microsoft".into(),
        version: 1,
        ..Default::default()
    });
    Ok(model.write_to_bytes()?)
}
