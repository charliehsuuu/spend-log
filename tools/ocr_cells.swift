// 逐格辨識：把 PDF 某一頁的指定小方格（例：一列的「台幣金額」欄）各自裁下來，用 macOS 內建 Vision 辨識。
// 一格只有一個數字或一段店名，比整頁一起辨識準很多（中信帳單金額欄有底紋）。只在這台 Mac 上處理。
// 用法：swift tools/ocr_cells.swift <PDF>   ← 從標準輸入讀每行一個 JSON：{"id":"r1a","page":2,"x0":0.44,"y0":0.30,"x1":0.52,"y1":0.31}
// 輸出：每行一個 JSON：{"id":"r1a","text":"1,078"}
import Foundation
import PDFKit
import Vision

let args = CommandLine.arguments
guard args.count == 2, let doc = PDFDocument(url: URL(fileURLWithPath: args[1])), !doc.isLocked else {
  FileHandle.standardError.write("用法：swift tools/ocr_cells.swift <沒密碼的 PDF>\n".data(using: .utf8)!)
  exit(2)
}

let scale: CGFloat = 4.0
var pages: [Int: CGImage] = [:]
func pageImage(_ n: Int) -> CGImage? {
  if let img = pages[n] { return img }
  guard let page = doc.page(at: n - 1) else { return nil }
  let box = page.bounds(for: .mediaBox)
  let w = Int(box.width * scale), h = Int(box.height * scale)
  guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                            space: CGColorSpaceCreateDeviceRGB(),
                            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
  ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
  ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
  ctx.scaleBy(x: scale, y: scale)
  page.draw(with: .mediaBox, to: ctx)
  pages[n] = ctx.makeImage()
  return pages[n]
}

/// 轉成純黑白：比門檻暗的變黑、其他變白，去掉帳單的防偽底紋
func binarize(_ img: CGImage, _ threshold: UInt8) -> CGImage? {
  let w = img.width, h = img.height
  guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                            space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue),
        let _ = Optional(ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))),
        let data = ctx.data else { return nil }
  let p = data.bindMemory(to: UInt8.self, capacity: ctx.bytesPerRow * h)
  for i in 0..<(ctx.bytesPerRow * h) { p[i] = p[i] < threshold ? 0 : 255 }
  return ctx.makeImage()
}

while let line = readLine() {
  guard let data = line.data(using: .utf8),
        let req = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        let id = req["id"] as? String, let pg = req["page"] as? Int,
        let x0 = req["x0"] as? Double, let y0 = req["y0"] as? Double,
        let x1 = req["x1"] as? Double, let y1 = req["y1"] as? Double,
        let img = pageImage(pg) else { continue }
  let W = Double(img.width), H = Double(img.height)
  var text = ""
  var crop = img.cropping(to: CGRect(x: x0 * W, y: y0 * H, width: (x1 - x0) * W, height: (y1 - y0) * H))
  if let t = req["bin"] as? Int, let c = crop { crop = binarize(c, UInt8(max(1, min(254, t)))) }
  if let cell = crop {
    let r = VNRecognizeTextRequest()
    r.recognitionLevel = .accurate
    // 數字欄只用英文模型（"lang":"en"），短數字（例：45）比較認得出來
    r.recognitionLanguages = (req["lang"] as? String) == "en" ? ["en-US"] : ["zh-Hant", "en-US"]
    r.usesLanguageCorrection = false
    r.minimumTextHeight = 0
    try? VNImageRequestHandler(cgImage: cell, options: [:]).perform([r])
    let results = (r.results ?? []).sorted { $0.boundingBox.minX < $1.boundingBox.minX }
    if (req["detail"] as? Bool) == true {
      // 逐項輸出（含在整頁的高度），給「整條欄位」辨識後對回每一列用
      let items: [[String: Any]] = results.compactMap { o in
        guard let t = o.topCandidates(1).first?.string else { return nil }
        let cy = y0 + (1 - o.boundingBox.midY) * (y1 - y0)
        return ["text": t, "cy": cy]
      }
      if let out = try? JSONSerialization.data(withJSONObject: ["id": id, "items": items]),
         let s = String(data: out, encoding: .utf8) { print(s) }
      continue
    }
    text = results.compactMap { $0.topCandidates(1).first?.string }.joined(separator: " ")
  }
  if let out = try? JSONSerialization.data(withJSONObject: ["id": id, "text": text]),
     let s = String(data: out, encoding: .utf8) {
    print(s)
  }
}
