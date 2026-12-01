// 用 macOS 內建的文字辨識（Vision）讀「整頁都是圖片」的 PDF（例：中信信用卡帳單）。
// 只在這台 Mac 上處理，不會把帳單傳到網路上。
// 用法：swift tools/ocr_pdf.swift <沒密碼的 PDF>
// 輸出：每行一個 JSON：{"page":1,"x":0.12,"y":0.34,"w":0.2,"h":0.01,"text":"..."}（座標 0～1，y 從上往下）
import Foundation
import PDFKit
import Vision

guard CommandLine.arguments.count == 2 else {
  FileHandle.standardError.write("用法：swift tools/ocr_pdf.swift <PDF>\n".data(using: .utf8)!)
  exit(2)
}
let url = URL(fileURLWithPath: CommandLine.arguments[1])
guard let doc = PDFDocument(url: url) else {
  FileHandle.standardError.write("打不開 PDF\n".data(using: .utf8)!)
  exit(1)
}
if doc.isLocked {
  FileHandle.standardError.write("這份 PDF 還有密碼\n".data(using: .utf8)!)
  exit(1)
}

let scale: CGFloat = 3.0  // 放大三倍再辨識，數字比較準
for i in 0..<doc.pageCount {
  guard let page = doc.page(at: i) else { continue }
  let box = page.bounds(for: .mediaBox)
  let w = Int(box.width * scale), h = Int(box.height * scale)
  let cs = CGColorSpaceCreateDeviceRGB()
  guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: cs,
                            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { continue }
  ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
  ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
  ctx.scaleBy(x: scale, y: scale)
  page.draw(with: .mediaBox, to: ctx)
  guard let img = ctx.makeImage() else { continue }

  // 整頁一次辨識會漏字（表格太密），所以切成一條條橫帶分開辨識，再把座標換回整頁
  // 跑兩輪，第二輪橫帶錯開半條，兩輪結果都輸出（重複的由 Python 端去掉），漏字比較少
  let band = 0.06, overlap = 0.02
  for start in [0.0, 0.03] {
  var y0 = start
  while y0 < 1.0 {
    let y1 = min(1.0, y0 + band)
    let rect = CGRect(x: 0, y: y0 * Double(h), width: Double(w), height: (y1 - y0) * Double(h))
    if let strip = img.cropping(to: rect) {
      let req = VNRecognizeTextRequest()
      req.recognitionLevel = .accurate
      req.recognitionLanguages = ["zh-Hant", "en-US"]
      req.usesLanguageCorrection = false
      try? VNImageRequestHandler(cgImage: strip, options: [:]).perform([req])
      // 只收中心點落在這條帶「中間區」的字，重疊區交給相鄰那條，避免重複
      let lo = y0 <= start ? 0.0 : y0 + overlap / 2
      let hi = y1 >= 1.0 ? 1.0 : y1 - overlap / 2
      for obs in req.results ?? [] {
        guard let top = obs.topCandidates(1).first else { continue }
        let b = obs.boundingBox
        let top_y = y0 + (1 - b.maxY) * (y1 - y0)
        let hgt = b.height * (y1 - y0)
        let cy = top_y + hgt / 2
        if cy < lo || cy >= hi { continue }
        let row: [String: Any] = ["page": i + 1, "x": b.minX, "y": top_y, "w": b.width, "h": hgt, "text": top.string]
        if let data = try? JSONSerialization.data(withJSONObject: row), let s = String(data: data, encoding: .utf8) {
          print(s)
        }
      }
    }
    if y1 >= 1.0 { break }
    y0 = y1 - overlap
  }
  }
}
