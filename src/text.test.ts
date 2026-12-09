import { assert, describe, test } from 'orca/testing'
import { prepareSentences, isPlayable, MAX_SENTENCES } from './text'
import type { Sentence } from './protocol'

const texts = (s: readonly Sentence[]) => s.filter((x) => x.kind === 'text').map((x) => x.text)
const codes = (s: readonly Sentence[]) => s.filter((x) => x.kind === 'code')

describe('markdown cleaning', () => {
  test('strips emphasis, strike, inline code and headings', () => {
    const s = prepareSentences('# 标题\n这是 **加粗** 和 *斜体* 与 ~~删除线~~ 以及 `code` 文本。', {
      skipCodeBlocks: true
    })
    assert.deepEqual(texts(s), ['标题 这是 加粗 和 斜体 与 删除线 以及 code 文本。'])
  })

  test('links keep their text, bare URLs become 链接', () => {
    const s = prepareSentences(
      '参考 [官方文档](https://example.com/docs) 或者直接访问 https://example.com/very/long/path?q=1 也可以。',
      { skipCodeBlocks: true }
    )
    assert.deepEqual(texts(s), ['参考 官方文档 或者直接访问 链接 也可以。'])
  })

  test('link whose text is itself a URL collapses to 链接', () => {
    const s = prepareSentences('看 [https://example.com/a/b](https://example.com/a/b) 这个。', {
      skipCodeBlocks: true
    })
    assert.deepEqual(texts(s), ['看 链接 这个。'])
  })

  test('images keep alt text', () => {
    const s = prepareSentences('截图 ![架构图](https://example.com/img.png) 如下。', { skipCodeBlocks: true })
    assert.deepEqual(texts(s), ['截图 架构图 如下。'])
  })

  test('list markers and blockquotes are removed', () => {
    const s = prepareSentences('- 第一项\n- 第二项\n  - 嵌套项\n1. 有序项\n> 引用内容', { skipCodeBlocks: true })
    assert.deepEqual(texts(s), ['第一项', '第二项', '嵌套项', '有序项', '引用内容'])
  })

  test('tables become readable rows, separators dropped', () => {
    const s = prepareSentences('| 名称 | 值 |\n| --- | --- |\n| 甲 | 1 |\n| 乙 | 2 |', { skipCodeBlocks: true })
    assert.deepEqual(texts(s), ['名称，值', '甲，1', '乙，2'])
  })

  test('horizontal rules are dropped', () => {
    const s = prepareSentences('上文\n\n---\n\n下文', { skipCodeBlocks: true })
    assert.deepEqual(texts(s), ['上文', '下文'])
  })

  test('html tags, footnote markers and emoji are removed', () => {
    const s = prepareSentences('<b>重要</b>提示[^1] 🎉 完成即可。[1]', { skipCodeBlocks: true })
    assert.deepEqual(texts(s), ['重要提示 完成即可。'])
  })

  test('inline math delimiters are stripped', () => {
    const s = prepareSentences('面积为 $A = 3$ 平方米。', { skipCodeBlocks: true })
    assert.deepEqual(texts(s), ['面积为 A = 3 平方米。'])
  })
})

describe('code blocks', () => {
  test('skipped code blocks become one placeholder item each', () => {
    const s = prepareSentences('前文。\n```ts\nconst a = 1;\nconst b = 2;\nconst c = 3;\n```\n后文。', {
      skipCodeBlocks: true
    })
    assert.deepEqual(texts(s), ['前文。', '后文。'])
    const code = codes(s)
    assert.equal(code.length, 1)
    assert.equal(code[0].text, '')
    assert.match(code[0].info ?? '', /ts/)
    assert.match(code[0].info ?? '', /3 行/)
  })

  test('fence without language still works; unclosed fence ends at EOF', () => {
    const s = prepareSentences('```\nplain code\n```\n之后正常。', { skipCodeBlocks: true })
    assert.equal(codes(s).length, 1)
    assert.deepEqual(texts(s), ['之后正常。'])
    const s2 = prepareSentences('开始\n```py\nprint(1)\nnever closed', { skipCodeBlocks: true })
    assert.equal(codes(s2).length, 1)
    assert.deepEqual(texts(s2), ['开始'])
  })

  test('with skipCodeBlocks off, code is read as text', () => {
    const s = prepareSentences('```js\nconst x = 1;\n```', { skipCodeBlocks: false })
    assert.equal(codes(s).length, 0)
    assert.equal(texts(s).length > 0, true)
    assert.match(texts(s)[0], /const x = 1/)
  })

  test('tilde fences are supported', () => {
    const s = prepareSentences('~~~\ncode\n~~~\n尾巴。', { skipCodeBlocks: true })
    assert.equal(codes(s).length, 1)
    assert.deepEqual(texts(s), ['尾巴。'])
  })
})

describe('sentence splitting', () => {
  test('short heading and fragment join the following sentence, without crossing code', () => {
    const s = prepareSentences('# 结论\n短句。\n这是后续较长的完整解释，适合放在一次合成中。\n```ts\nx\n```\n下一节。\n这是另一段足够长的正文，应该与小标题合并。', { skipCodeBlocks: true })
    assert.deepEqual(texts(s), [
      '结论 短句。 这是后续较长的完整解释，适合放在一次合成中。',
      '下一节。 这是另一段足够长的正文，应该与小标题合并。'
    ])
    assert.equal(codes(s).length, 1)
  })
  test('splits on CJK terminators', () => {
    const s = prepareSentences('第一句。第二句！第三句？最后；结束。', { skipCodeBlocks: true })
    assert.deepEqual(texts(s), ['第一句。', '第二句！', '第三句？', '最后；', '结束。'])
  })

  test('keeps the terminator followed by a closing quote together', () => {
    const s = prepareSentences('他说：“开始吧！”然后就走了。', { skipCodeBlocks: true })
    assert.deepEqual(texts(s), ['他说：“开始吧！”', '然后就走了。'])
  })

  test('splits on Latin terminators followed by space', () => {
    const s = prepareSentences('First one. Second one! Third? Done', { skipCodeBlocks: true })
    assert.deepEqual(texts(s), ['First one.', 'Second one!', 'Third?', 'Done'])
  })

  test('does not split decimals or abbreviations', () => {
    const s = prepareSentences('圆周率是 3.14159。参考 e.g. 这类缩写不切断。详见 Dr. Wang 的说明。', {
      skipCodeBlocks: true
    })
    const joined = texts(s).join('|')
    assert.equal(joined.includes('3.14159'), true)
    assert.equal(joined.includes('e.g.'), true)
    assert.equal(joined.includes('Dr.'), true)
  })

  test('splits long CJK sentences at clause separators', () => {
    const long = '这一段话特别长，用来验证自动拆分，因为它超过八十个字符的限制，所以要在逗号附近断开，' +
      '保证每一句都足够短，方便逐句跟读，不容易走神，也不会漏掉内容，最后一句正常结束。'
    const s = prepareSentences(long, { skipCodeBlocks: true })
    for (const t of texts(s)) {
      assert.equal(Array.from(t).length <= 81, true, `too long: ${Array.from(t).length}`)
    }
    // 81 characters just exceed the 80-char cap: one mid-sentence cut makes two pieces.
    assert.equal(texts(s).length >= 2, true)
  })

  test('drops empty and punctuation-only pieces', () => {
    const s = prepareSentences('。。。 ！！！ 真实内容。', { skipCodeBlocks: true })
    assert.deepEqual(texts(s), ['真实内容。'])
  })

  test('caps the number of sentences', () => {
    const long = Array.from({ length: 2000 }, () => '句子。').join('')
    const s = prepareSentences(long, { skipCodeBlocks: true })
    assert.equal(s.length <= MAX_SENTENCES, true)
  })

  test('empty input yields no sentences', () => {
    assert.deepEqual(prepareSentences('', { skipCodeBlocks: true }), [])
    assert.deepEqual(prepareSentences('```\n\n```', { skipCodeBlocks: true }).length, 1)
  })
})

describe('isPlayable', () => {
  test('rejects empty or symbol-only text', () => {
    assert.equal(isPlayable(''), false)
    assert.equal(isPlayable('   '), false)
    assert.equal(isPlayable('。！'), false)
    assert.equal(isPlayable('好的'), true)
    assert.equal(isPlayable('ok'), true)
  })
})

describe('long synthetic markdown stays responsive', () => {
  const options = { skipCodeBlocks: true }
  const fast = (source: string) => {
    prepareSentences(source, options) // warm the parser before timing
    const start = performance.now()
    const result = prepareSentences(source, options)
    const elapsed = performance.now() - start
    assert.equal(elapsed < 50, true, `prepareSentences took ${elapsed.toFixed(1)} ms for ${source.length} characters`)
    return result
  }

  test('heading with a long unmatched whitespace suffix', () => {
    const result = fast('# 甲' + ' '.repeat(19_996) + '乙')
    assert.equal(texts(result).join('').includes('甲'), true)
    assert.equal(texts(result).join('').includes('乙'), true)
  })

  test('unclosed links and footnotes do not rescan the remaining document', () => {
    const result = fast('['.repeat(10_000) + '甲'.repeat(10_000))
    assert.equal(texts(result).join('').endsWith('甲'.repeat(100)), true)
    assert.equal(fast(('[^](').repeat(4_000) + '结束').length > 0, true)
  })

  test('long unpunctuated text is split without losing characters', () => {
    const result = fast('甲'.repeat(20_000))
    assert.equal(texts(result).join(''), '甲'.repeat(20_000))
    assert.equal(texts(result).every((s) => s.length <= 300), true)
  })

  test('tables, symbols and an unclosed code fence', () => {
    const table = Array.from({ length: 200 }, (_, i) => `| 项目${i} | ${'*_`'.repeat(20)} |`).join('\n')
    const result = fast(table + '\n```ts\n' + 'x'.repeat(10_000))
    assert.equal(codes(result).length, 1)
    assert.equal(texts(result)[0].startsWith('项目0'), true)
    assert.equal(result.length <= MAX_SENTENCES, true)
  })

  test('long fence marker and repeated emphasis symbols', () => {
    const result = fast('`'.repeat(10_000) + ' x y\n' + '*_'.repeat(5_000) + '结束')
    assert.equal(texts(result).some((s) => s.includes('结束')), true)
  })

  test('unclosed code content is bounded when code reading is enabled', () => {
    const source = '```txt\n' + '甲'.repeat(20_000)
    prepareSentences(source, { skipCodeBlocks: false })
    const start = performance.now()
    const result = prepareSentences(source, { skipCodeBlocks: false })
    assert.equal(performance.now() - start < 50, true)
    assert.equal(texts(result).join(''), '甲'.repeat(20_000))
  })
})
